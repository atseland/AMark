/** Scripted scrolling is animated unless the system asks for reduced motion (CSS cannot override it). */
export function scrollMotion(): ScrollBehavior {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}
