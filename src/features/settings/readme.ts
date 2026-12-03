/**
 * The README is written for the repository page. Shown inside the app it keeps its text, but loses
 * what would not render there: comment blocks (shown as literal text without raw HTML) and pictures
 * with relative paths (the app does not carry them), and status badges (remote images, which the
 * app's content policy does not load).
 */
export function readmeForApp(markdown: string): string {
  let noted = false;
  return (
    markdown
      // Only blocks that start a line: a marker quoted in a sentence stays.
      .replace(/^<!--[\s\S]*?-->[ \t]*(?:\r?\n|$)/gm, "")
      // A line of badges: linked remote images and nothing else.
      .replace(/^(?:[ \t]*\[!\[[^\]\n]*\]\(https?:[^)\n]*\)\]\([^)\n]*\))+[ \t]*(?:\r?\n)+/gm, "")
      .replace(/^!\[[^\]\n]*\]\((?!https?:|data:)[^)\n]*\)[ \t]*$/gm, () => {
        if (noted) return "";
        noted = true;
        return "*The demo and screenshots are in the README on GitHub.*";
      })
  );
}
