/** Animate view changes without remounting editors or losing their state. */
export function enterView(key: unknown) {
  // Reading the key makes the attachment run again when the view changes.
  void key;
  return (node: HTMLElement) => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let animation: Animation | undefined;
    function enter() {
      animation?.cancel();
      if (preference.matches || !node.getClientRects().length) return;
      animation = node.animate([
        // Document bounds drive zoom and editing: never transform this ancestor.
        { opacity: 0 },
        { opacity: 1 },
      ], { duration: 180, easing: "cubic-bezier(.2,.7,.3,1)" });
    }
    const cancel = () => { if (preference.matches) animation?.cancel(); };
    preference.addEventListener("change", cancel);
    enter();
    return () => { animation?.cancel(); preference.removeEventListener("change", cancel); };
  };
}
