/**
 * Mermaid in the app's palette: its "base" theme, with every colour taken from a token of index.css.
 * Mermaid does colour arithmetic, so it needs the resolved values rather than `var(--…)`.
 */

/** Mermaid's theme variables by the token that colours them. Pie and git slices follow the review hues. */
export const MERMAID_TOKENS: Record<string, string> = {
  background: "bg",
  textColor: "fg",
  titleColor: "heading",
  lineColor: "muted",
  // boxes
  primaryColor: "surface",
  primaryTextColor: "fg",
  primaryBorderColor: "control-border",
  secondaryColor: "code-block-bg",
  secondaryTextColor: "fg",
  secondaryBorderColor: "line-strong",
  tertiaryColor: "app",
  tertiaryTextColor: "fg",
  tertiaryBorderColor: "line-strong",
  mainBkg: "surface",
  nodeBorder: "control-border",
  nodeTextColor: "fg",
  classText: "fg",
  clusterBkg: "app",
  clusterBorder: "line-strong",
  edgeLabelBackground: "bg",
  labelBackgroundColor: "bg",
  altBackground: "app",
  attributeBackgroundColorOdd: "bg",
  attributeBackgroundColorEven: "app",
  // notes
  noteBkgColor: "selection",
  noteTextColor: "fg",
  noteBorderColor: "comment",
  // sequence
  actorBkg: "surface",
  actorBorder: "control-border",
  actorTextColor: "fg",
  actorLineColor: "control-border",
  signalColor: "muted",
  signalTextColor: "fg",
  labelBoxBkgColor: "card",
  labelBoxBorderColor: "control-border",
  labelTextColor: "fg",
  loopTextColor: "fg",
  activationBkgColor: "code-block-bg",
  activationBorderColor: "control-border",
  sequenceNumberColor: "bg",
  // gantt
  sectionBkgColor: "app",
  altSectionBkgColor: "bg",
  sectionBkgColor2: "surface",
  gridColor: "line-strong",
  todayLineColor: "danger",
  taskBkgColor: "surface",
  taskBorderColor: "accent",
  taskTextColor: "fg",
  taskTextLightColor: "fg",
  taskTextDarkColor: "fg",
  taskTextOutsideColor: "fg",
  activeTaskBkgColor: "card",
  activeTaskBorderColor: "accent",
  doneTaskBkgColor: "code-block-bg",
  doneTaskBorderColor: "control-border",
  critBkgColor: "card",
  critBorderColor: "danger",
  errorBkgColor: "card",
  errorTextColor: "danger",
  // pie
  pie1: "rv-app",
  pie2: "rv-agent",
  pie3: "rv-incoming",
  pie4: "comment",
  pie5: "rv-mixed",
  pie6: "rv-del",
  pie7: "accent",
  pie8: "faint",
  pieSectionTextColor: "bg",
  pieTitleTextColor: "heading",
  pieLegendTextColor: "fg",
  pieStrokeColor: "bg",
  pieOuterStrokeColor: "control-border",
  // git graph
  git0: "rv-app",
  git1: "rv-agent",
  git2: "rv-incoming",
  git3: "comment",
  git4: "rv-mixed",
  git5: "rv-del",
  git6: "accent",
  git7: "faint",
  gitBranchLabel0: "bg",
  gitBranchLabel1: "bg",
  gitBranchLabel2: "bg",
  gitBranchLabel3: "bg",
  gitBranchLabel4: "bg",
  gitBranchLabel5: "bg",
  gitBranchLabel6: "bg",
  gitBranchLabel7: "bg",
};

export function mermaidVariables(read: (token: string) => string, dark: boolean): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = { darkMode: dark, pieOpacity: "1" };
  for (const [name, token] of Object.entries(MERMAID_TOKENS)) {
    const value = read(token).trim();
    // Without a stylesheet (tests) Mermaid keeps its own value.
    if (value) out[name] = value;
  }
  return out;
}

/**
 * The variables for one theme, whichever one the window shows (an export is always drawn light):
 * read from an element that asks index.css for that theme's tokens.
 */
export function themeVariables(theme: "light" | "dark"): Record<string, string | boolean> {
  const probe = document.createElement("div");
  probe.dataset.theme = theme;
  probe.hidden = true;
  document.body.appendChild(probe);
  try {
    const style = getComputedStyle(probe);
    return mermaidVariables((token) => style.getPropertyValue(`--${token}`), theme === "dark");
  } finally {
    probe.remove();
  }
}
