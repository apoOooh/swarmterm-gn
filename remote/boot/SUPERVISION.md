# Background worker lifecycle

The boot worker reads one supervisor-approved launch snapshot. Changing the
snapshot or pairing requires restarting the worker. It never accepts a shell
command or launch path from the browser.

* The first attached or created pane starts the paired connection. An
  acknowledged spawn indicates a live terminal. It cannot prove the CLI
  has finished loading, authenticated, or reached an editable prompt.
  Live output remains available during prompts, but message input requires
  a recognized empty composer. An inverse cursor over Claude's dim
  placeholder is handled as in the desktop app.
* If only some panes are available, the worker reports partial connectivity.
  If every pane exits, it disconnects and reports waiting. It rechecks missing
  and exited panes independently with increasing delays up to one minute.
  A restart gets a fresh terminal parser, generation and input authorization.
  An intentional CLI exit will also trigger a retry until the worker stops.
* On supervisor EOF the worker immediately stops accepting phone messages.
  It waits for the current host operation and reports a single stdout line
  beginning with `drained ` followed by a JSON array of acknowledged
  terminal and spawn IDs. A lost create acknowledgment prevents a success
  report. The supervisor must independently validate adoption of the listed
  generations. A successful drain alone cannot establish desktop readiness.

The simulated-host regression suite covers retries, exits, shutdown during a
delayed creation and refusal to claim a drain after an uncertain creation.
It does not exercise a real Windows boot or guarantee profile availability.

## Lost worker acknowledgment

The terminal host retains a ledger of admitted creates across authenticated
connections. A replacement client's inventory waits for those creates, even
when the worker closed its pipe before receiving a reply. New creates with
the same terminal ID are refused while the old one is pending. A superseded
connection cannot register a buffered create after the new hello succeeds.

The pre-login desktop gate rejects failed discovery, including an expired
list deadline, even when no generation report survived the worker. A normal
desktop launch outside this gate keeps its existing startup behavior. Use
the matching host binary for this test. Earlier hosts lack the ledger.
