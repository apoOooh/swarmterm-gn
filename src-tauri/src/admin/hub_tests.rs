use super::super::session::Problem;
use super::*;

fn server(label: &str) -> Server {
    Server {
        label: label.into(),
        user: "someone".into(),
        host: "box.example".into(),
        port: 2222,
        fingerprint: format!("SHA256:{}", "b".repeat(43)),
        plink: "plink".into(),
    }
}

fn hub() -> Hub {
    Hub {
        config: Config {
            enabled: true,
            servers: vec![server("one"), server("two")],
        },
        ..Hub::default()
    }
}

fn pane(id: &str) -> Pane {
    Pane {
        id: id.into(),
        generation: "g1".into(),
    }
}

fn ticket(hub: &Hub) -> (String, String) {
    let view = hub.request_view().unwrap();
    (view.id, view.ticket.unwrap())
}

const ALIVE: fn(&str) -> Option<String> = |_| Some("g1".into());

#[test]
fn only_enabled_known_labels_and_one_request_at_a_time() {
    let now = Instant::now();
    let mut off = Hub::default();
    assert!(off.ask(pane("a"), "one", "x", 120, now).is_err());
    assert_eq!(off.agent_view("a").state, "off");
    let mut hub = hub();
    assert!(hub.ask(pane("a"), "someone@box", "x", 120, now).is_err());
    assert!(hub.ask(pane("a"), "one", " \u{202e}\n", 120, now).is_err());
    hub.ask(pane("a"), "one", "x", 120, now).unwrap();
    let first = ticket(&hub);
    // The same question again changes nothing, not even the deadline.
    hub.ask(pane("a"), "one", "y", 5, now).unwrap();
    assert_eq!(ticket(&hub), first);
    assert_eq!(hub.request_view().unwrap().reason, "x");
    assert!(hub.ask(pane("a"), "two", "x", 120, now).is_err());
    assert!(hub.ask(pane("b"), "one", "x", 120, now).is_err());
    assert_eq!(hub.agent_view("a").state, "waiting");
    assert_eq!(hub.agent_view("b").state, "none");
    assert_eq!(hub.agent_view("b").hosts, ["one", "two"]);
}

#[test]
fn a_ticket_works_once_for_its_own_request() {
    let now = Instant::now();
    let mut hub = hub();
    hub.ask(pane("a"), "one", "x", 30, now).unwrap();
    let (id, first) = ticket(&hub);
    assert!(hub.attempt(&id, "other", now, ALIVE).is_none());
    assert!(hub.attempt("other", &first, now, ALIVE).is_none());
    let attempt = hub.attempt(&id, &first, now, ALIVE).unwrap();
    assert_eq!((attempt.idle, attempt.server.label.as_str()), (30, "one"));
    assert!(hub.attempt(&id, &first, now, ALIVE).is_none());
    assert_eq!(hub.agent_view("a").state, "connecting");
    hub.finished(&id, End::Wrong, now);
    let view = hub.request_view().unwrap();
    assert_eq!((view.attempts, view.problem), (2, Some("wrong")));
    assert_ne!(view.ticket.as_deref(), Some(first.as_str()));
    assert!(hub.attempt(&id, &first, now, ALIVE).is_none());
    let (id, last) = ticket(&hub);
    assert!(hub.attempt(&id, &last, now + WAIT, ALIVE).is_none());
    assert_eq!(hub.agent_view("a").state, "expired");
}

#[test]
fn three_attempts_then_a_cool_down_for_every_pane() {
    let now = Instant::now();
    let mut hub = hub();
    hub.ask(pane("a"), "one", "x", 120, now).unwrap();
    for end in [End::Wrong, End::Failed(Problem::Network), End::Wrong] {
        let (id, ticket) = ticket(&hub);
        hub.attempt(&id, &ticket, now, ALIVE).unwrap();
        hub.finished(&id, end, now);
    }
    assert!(hub.request_view().is_none());
    assert_eq!(hub.outcome().unwrap().code, "wrong");
    assert_eq!(hub.agent_view("a").state, "wrong");
    for id in ["a", "b"] {
        assert!(hub.ask(pane(id), "one", "x", 120, now + COOL_DOWN).is_err());
    }
    hub.ask(pane("b"), "one", "x", 120, now + LONG_COOL_DOWN)
        .unwrap();
}

#[test]
fn a_refusal_or_no_answer_starts_a_cool_down() {
    let now = Instant::now();
    let mut hub = hub();
    hub.ask(pane("a"), "one", "x", 120, now).unwrap();
    assert!(!hub.deny("other", now));
    let (id, old) = ticket(&hub);
    assert!(hub.deny(&id, now));
    assert!(hub.attempt(&id, &old, now, ALIVE).is_none());
    assert_eq!(hub.agent_view("a").state, "denied");
    assert!(hub.ask(pane("b"), "two", "x", 120, now).is_err());
    let later = now + COOL_DOWN;
    hub.ask(pane("a"), "one", "x", 120, later).unwrap();
    assert!(!hub.sweep(later, ALIVE));
    assert!(hub.sweep(later + WAIT, ALIVE));
    assert_eq!(hub.agent_view("a").state, "expired");
    assert!(hub.ask(pane("a"), "one", "x", 120, later + WAIT).is_err());
}

#[test]
fn a_closed_or_restarted_pane_cancels_its_request_even_while_connecting() {
    let now = Instant::now();
    for alive in [(|_: &str| None) as fn(&str) -> Option<String>, |_| {
        Some("g2".into())
    }] {
        let mut hub = hub();
        hub.ask(pane("a"), "one", "x", 120, now).unwrap();
        let (id, ticket) = ticket(&hub);
        let attempt = hub.attempt(&id, &ticket, now, ALIVE).unwrap();
        assert!(hub.sweep(now, alive));
        assert!(attempt.stop.load(Ordering::SeqCst));
        // A session that opens a moment too late is not taken over.
        hub.event(&id, Event::Open, now, 1, ALIVE);
        assert!(hub.session_view().is_none());
        hub.finished(&id, End::Cancelled, now);
        assert_eq!(hub.agent_view("a").state, "cancelled");
        assert!(!hub.busy());
    }
}

#[test]
fn a_pane_that_just_went_away_can_neither_be_answered_nor_opened() {
    let now = Instant::now();
    let restarted = |_: &str| Some("g2".to_string());
    let mut early = hub();
    early.ask(pane("a"), "one", "x", 120, now).unwrap();
    let (id, first) = ticket(&early);
    assert!(early.attempt(&id, &first, now, restarted).is_none());
    assert_eq!(early.agent_view("a").state, "cancelled");
    let mut late = hub();
    late.ask(pane("a"), "one", "x", 120, now).unwrap();
    let (id, first) = ticket(&late);
    let attempt = late.attempt(&id, &first, now, ALIVE).unwrap();
    late.event(&id, Event::Open, now, 1, restarted);
    assert!(late.session_view().is_none());
    assert!(attempt.stop.load(Ordering::SeqCst));
}

fn open(hub: &mut Hub, now: Instant) -> (String, Arc<AtomicBool>) {
    hub.ask(pane("a"), "one", "x", 120, now).unwrap();
    let (id, ticket) = ticket(hub);
    let stop = hub.attempt(&id, &ticket, now, ALIVE).unwrap().stop;
    hub.event(&id, Event::Open, now, 7, ALIVE);
    (id, stop)
}

#[test]
fn a_session_is_shown_and_ended_by_the_user_or_its_pane_only() {
    let now = Instant::now();
    let mut hub = hub();
    let (id, stop) = open(&mut hub, now);
    hub.event(&id, Event::Jobs(3), now, 8, ALIVE);
    let view = hub.session_view().unwrap();
    assert_eq!(view.target, "someone@box.example:2222");
    assert_eq!((view.jobs, view.opened_ms, view.ending), (3, 7, false));
    assert_eq!(hub.agent_view("b").state, "open");
    hub.ask(pane("b"), "one", "x", 120, now).unwrap();
    assert!(hub.ask(pane("a"), "two", "x", 120, now).is_err());
    assert!(!hub.end(None, Some("b")) && !hub.end(Some("other"), None));
    assert!(!stop.load(Ordering::SeqCst));
    assert!(hub.end(None, Some("a")) && stop.load(Ordering::SeqCst));
    assert!(hub.session_view().unwrap().ending);
    assert!(hub.ask(pane("a"), "one", "x", 120, now).is_err());
    hub.finished(&id, End::Closed("stop"), now);
    assert_eq!(hub.agent_view("a").state, "stop");
    hub.ask(pane("a"), "one", "x", 120, now).unwrap();
}

#[test]
fn a_session_survives_a_restart_of_its_pane_but_not_its_end() {
    let now = Instant::now();
    let mut hub = hub();
    let (_, stop) = open(&mut hub, now);
    hub.sweep(now, |_| None);
    hub.sweep(now + PANE_GONE / 2, |_| Some("g2".into()));
    hub.sweep(now + PANE_GONE, |_| None);
    assert!(!stop.load(Ordering::SeqCst));
    assert!(hub.sweep(now + PANE_GONE * 2, |_| None));
    assert!(stop.load(Ordering::SeqCst));
}

#[test]
fn removing_a_server_or_switching_off_ends_what_uses_it() {
    let now = Instant::now();
    let mut hub = hub();
    let (_, stop) = open(&mut hub, now);
    let mut config = hub.config.clone();
    config.servers.retain(|s| s.label != "two");
    hub.configure(config.clone(), now);
    assert!(!stop.load(Ordering::SeqCst));
    config.enabled = false;
    hub.configure(config, now);
    assert!(stop.load(Ordering::SeqCst));
    assert!(hub.agent_view("a").hosts.is_empty());
}

#[test]
fn reasons_are_one_short_line_of_visible_text() {
    assert_eq!(
        clean_reason("in\u{202e}stall\n\x1b[31m  nginx\u{200b}"),
        "install [31m nginx"
    );
    let long = clean_reason(&"ä".repeat(400));
    assert_eq!(long.chars().count(), 200);
    assert!(long.ends_with('…'));
}

#[test]
fn withdrawing_again_and_again_waits_longer_each_time() {
    let minutes = |n: u64| Duration::from_secs(n * 60);
    let mut now = Instant::now();
    let mut hub = hub();
    let withdraw = |hub: &mut Hub, now: Instant| {
        hub.ask(pane("a"), "one", "x", 120, now).unwrap();
        assert!(!hub.withdraw(&pane("b"), now));
        let restarted = Pane {
            generation: "g2".into(),
            ..pane("a")
        };
        assert!(!hub.withdraw(&restarted, now));
        assert!(hub.withdraw(&pane("a"), now));
        assert_eq!(hub.agent_view("a").state, "cancelled");
        assert!(!hub.withdraw(&pane("a"), now));
    };
    for pause in [1, 5, 15, 15] {
        withdraw(&mut hub, now);
        let early = now + minutes(pause) - Duration::from_secs(1);
        // For every pane, not only the one that did it.
        assert!(hub.ask(pane("b"), "one", "x", 120, early).is_err());
        now += minutes(pause);
    }
    // A refusal does not reset it, a granted session does.
    hub.ask(pane("a"), "one", "x", 120, now).unwrap();
    let (id, _) = ticket(&hub);
    hub.deny(&id, now);
    now += COOL_DOWN;
    withdraw(&mut hub, now);
    assert!(hub
        .ask(pane("a"), "one", "x", 120, now + COOL_DOWN)
        .is_err());
    now += LONG_COOL_DOWN;
    let (id, _) = open(&mut hub, now);
    hub.finished(&id, End::Closed("stop"), now);
    withdraw(&mut hub, now);
    now += SHORT_COOL_DOWN;
    withdraw(&mut hub, now);
    // So does a long quiet time.
    now += WITHDRAWN_KEPT;
    withdraw(&mut hub, now);
    hub.ask(pane("a"), "one", "x", 120, now + SHORT_COOL_DOWN)
        .unwrap();
}

#[test]
fn stopping_everything_ends_a_request_an_attempt_and_a_session() {
    let now = Instant::now();
    let mut idle = hub();
    idle.stop_all(now);
    assert!(idle.outcome().is_none());
    let mut trying = hub();
    trying.ask(pane("a"), "one", "x", 120, now).unwrap();
    let (id, first) = ticket(&trying);
    let attempt = trying.attempt(&id, &first, now, ALIVE).unwrap();
    trying.stop_all(now);
    assert!(attempt.stop.load(Ordering::SeqCst));
    assert!(!trying.busy());
    assert_eq!(trying.agent_view("a").state, "cancelled");
    let mut opened = hub();
    let (_, stop) = open(&mut opened, now);
    opened.stop_all(now);
    assert!(stop.load(Ordering::SeqCst));
    assert!(opened.session_view().unwrap().ending);
}
