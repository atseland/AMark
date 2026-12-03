import type { ReactElement } from "react";

const PATHS = {
  sidebar: "M3 5.5A1.5 1.5 0 0 1 4.5 4h11A1.5 1.5 0 0 1 17 5.5v9a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5v-9ZM8 4v12",
  globe: "M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm-7 7h14M10 3c2 2 3 4.5 3 7s-1 5-3 7c-2-2-3-4.5-3-7s1-5 3-7Z",
  chat: "M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5v-6Z",
  folder: "M3 6.5A1.5 1.5 0 0 1 4.5 5h3l1.5 1.5h6A1.5 1.5 0 0 1 16.5 8v6a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 3.5 14V6.5Z",
  file: "M6 3.5h5l4 4V15a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 5 15V5A1.5 1.5 0 0 1 6 3.5ZM11 3.5V8h4",
  chevron: "m7.5 5 5 5-5 5",
  up: "M10 15.5v-11M5.5 9 10 4.5 14.5 9",
  down: "M10 4.5v11M5.5 11l4.5 4.5 4.5-4.5",
  search: "M9 3.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Zm6 11-2.5-2.5",
  list: "M4 6h12M4 10h12M4 14h8",
  plus: "M10 4.5v11M4.5 10h11",
  newFile: "M11 16.5H6.5A1.5 1.5 0 0 1 5 15V5a1.5 1.5 0 0 1 1.5-1.5H11l4 4V10M11 3.5V8h4m-1 4v5m-2.5-2.5h5",
  heading: "M5 4.5v11m8-11v11M5 10h8",
  image: "M3.5 5.5A1.5 1.5 0 0 1 5 4h10a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 15 16H5a1.5 1.5 0 0 1-1.5-1.5v-9ZM4 14l4-4 3 3 2-2 3.5 3.5M12.75 7.5h.5",
  comment: "M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3A1.5 1.5 0 0 1 4 11.5v-6ZM10 6.25v4.5M7.75 8.5h4.5",
  close: "m5.5 5.5 9 9m0-9-9 9",
  refresh: "M15.5 8A6 6 0 0 0 5 6.5M4.5 4v2.8h2.8M4.5 12A6 6 0 0 0 15 13.5M15.5 16v-2.8h-2.8",
  bold: "M6.5 4.5h4a2.5 2.5 0 0 1 0 5h-4v-5Zm0 5h4.5a2.5 2.5 0 0 1 0 5H6.5v-5Z",
  italic: "M8 4.5h6M6 15.5h6m1-11-3.5 11",
  code: "m7.5 6-4 4 4 4m5-8 4 4-4 4",
  quote: "M5 6.5h4v4H6.5C6.5 12 7 13 8 13.5M11 6.5h4v4h-2.5c0 1.5.5 2.5 1.5 3",
  bullet: "M8 6h8M8 10h8M8 14h8M4.5 6h.01M4.5 10h.01M4.5 14h.01",
  ordered: "M8.5 6h7.5M8.5 10h7.5M8.5 14h7.5M4 5l1-.5V8M3.8 11.7c.4-.8 1.6-.7 1.6.1 0 .9-1.6 1.2-1.6 2.2h1.8",
  codeblock: "M3.5 5.5A1.5 1.5 0 0 1 5 4h10a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 15 16H5a1.5 1.5 0 0 1-1.5-1.5v-9ZM8 8l-2 2 2 2m4-4 2 2-2 2",
  link: "M8.5 11.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8m1.1 3.4a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.8-.8",
  back: "m11.5 5-5 5 5 5",
  forward: "m8.5 5 5 5-5 5",
  gear: "M10 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm0-3.5.6 1.7 1.5.6 1.7-.7 1.3 1.3-.7 1.7.6 1.5 1.7.6v1.8l-1.7.6-.6 1.5.7 1.7-1.3 1.3-1.7-.7-1.5.6-.6 1.7H8.2l-.6-1.7-1.5-.6-1.7.7-1.3-1.3.7-1.7-.6-1.5-1.7-.6V8.6l1.7-.6.6-1.5-.7-1.7 1.3-1.3 1.7.7 1.5-.6.6-1.7h1.8Z",
  trash: "M4.5 6h11M8 6V4.5h4V6m-6 0 .5 9.5h7L14 6",
  pencil: "m12.5 4.5 3 3L7 16H4v-3l8.5-8.5Z",
  shield: "M10 3.5 15.5 5.5v4c0 3.5-2.2 5.8-5.5 7-3.3-1.2-5.5-3.5-5.5-7v-4L10 3.5Z",
  camera: "M4.5 6.5h2L8 4.5h4l1.5 2h2A1.5 1.5 0 0 1 17 8v6.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5V8a1.5 1.5 0 0 1 1.5-1.5ZM10 8.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z",
  // A bookmark: keep this page (not the camera, which attaches a picture to a chat message).
  capture: "M5.5 3.5h9v13L10 13.5 5.5 16.5v-13ZM10 6v4.5M7.75 8.25h4.5",
  captured: "M5.5 3.5h9v13L10 13.5 5.5 16.5v-13ZM7.5 8.5l1.8 1.8 3.2-3.6",
  selection: "M4 7V5.5A1.5 1.5 0 0 1 5.5 4H7m6 0h1.5A1.5 1.5 0 0 1 16 5.5V7m0 6v1.5a1.5 1.5 0 0 1-1.5 1.5H13m-6 0H5.5A1.5 1.5 0 0 1 4 14.5V13m3-4.5h6M7 11.5h4",
  more: "M4.5 10h.5M9.75 10h.5M15 10h.5",
  chevronDown: "m5 7.5 5 5 5-5",
  chevronUp: "m5 12.5 5-5 5 5",
  hourglass: "M5.5 3.5h9M5.5 16.5h9M7 3.5c0 5 6 5 6 13M13 3.5c0 5-6 5-6 13",
  stop: "M6 6h8v8H6z",
  // Send the conversation to the pane on the right.
  toPane: "M3.5 5A1.5 1.5 0 0 1 5 3.5h10A1.5 1.5 0 0 1 16.5 5v10a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15V5ZM11.5 3.5v13M5.5 10h3.5M7.5 8l2 2-2 2",
  plusMinus: "M10 4v7M6.5 7.5h7M6.5 15h7",
  check: "m4.5 10.5 3.5 3.5 7.5-8",
  alert: "M10 3.5 17 16H3L10 3.5ZM10 8.5v3M10 13.75v.25",
  agent: "M10 3v3M5.5 6h9A1.5 1.5 0 0 1 16 7.5V14a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 4 14V7.5A1.5 1.5 0 0 1 5.5 6ZM7.5 9.5v1M12.5 9.5v1M8 13h4",
  history: "M4.5 10a5.5 5.5 0 1 0 1.7-4M4.5 3.5V7H8M10 7v3.2l2.2 1.4",
  review: "M5 3.5h10v13H5v-13ZM8 8h4m-2-2v4m-2 3h4",
  external: "M8 4.5H5.5A1.5 1.5 0 0 0 4 6v8.5A1.5 1.5 0 0 0 5.5 16H14a1.5 1.5 0 0 0 1.5-1.5V12M11 4h5v5M16 4l-7 7",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon({ name, size = 16, className }: { name: IconName; size?: number; className?: string }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
