const standalone = window.matchMedia('(display-mode: standalone)')

// Only Apple's mobile browsers know this property.
const homeScreen = () => (navigator as { standalone?: boolean }).standalone

/** A Home Screen app on iPhone or iPad. It has storage of its own, and `window.open` does nothing there. */
export const homeScreenApp = () => homeScreen() === true

/** A browser on iPhone or iPad, where only the Share menu installs a page. */
export const appleBrowser = () => !homeScreenApp() &&
  (homeScreen() === false || /iPhone|iPad|iPod/.test(navigator.userAgent))

/** The page runs in a window without browser controls. */
export const installed = () => standalone.matches || homeScreenApp()

/** On a computer the tab itself can become the app window. */
export const onDisplayChange = (listener: () => void) => standalone.addEventListener('change', listener)

/** Asks the browser not to clear the pairing key when space runs low. A refusal changes nothing. */
export async function keepStorage() {
  if (!installed()) return
  await navigator.storage?.persist?.().catch(() => false)
}
