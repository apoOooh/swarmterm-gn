const standalone = window.matchMedia('(display-mode: standalone)')

/** A Home Screen app on iPhone or iPad. It has storage of its own, and `window.open` does nothing there. */
export const homeScreenApp = () => (navigator as { standalone?: boolean }).standalone === true

/** The page runs in a window without browser controls. */
export const installed = () => standalone.matches || homeScreenApp()

/** Asks the browser not to clear the pairing key when space runs low. A refusal changes nothing. */
export async function keepStorage() {
  if (!installed()) return
  await navigator.storage?.persist?.().catch(() => false)
}
