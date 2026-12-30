// One stroke weight for navigation at both normal and compact window sizes.
const paths = {
  devices: "M10 16H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v1M8 16v4m-3 0h5M15 10h6a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM17.5 18h1",
  control: "M4 4h7v9H4zM15 4h5v5h-5zM15 13h5v7h-5zM4 17h7v3H4z",
  stall: "M3 12h4l3-8 4 16 3-8h4",
  quota: "M12 3a9 9 0 1 1-8.4 5.8M3 3v6h6M12 7v5l4 2",
  inbox: "M3 13 6 5h12l3 8v6H3zM3 13h5l1.5 3h5l1.5-3h5",
  archive: "M3 4h18v5H3zM5 9v11h14V9M10 13h4",
  unarchive: "M3 4h18v5H3zM5 9v11h14V9M12 17v-5m-2.5 2.2L12 11.7l2.5 2.5",
  verify: "M4 11a8 8 0 1 1 2 6m-2-6V5m0 6h6M9 12l2 2 4-4",
  review: "M6 3h9l4 4v14H5V3zM14 3v5h5M8 14l2.5 2.5L16 11",
  interrupted: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM10 9v6m4-6v6",
  question: "M4 17V5h16v13H9l-5 3v-4Zm6-7a2 2 0 1 1 3 1.7c-.7.4-1 .5-1 1.3m0 2v.1",
  conflict: "M6 4v16M18 4v5a3 3 0 0 1-3 3H9M3 7l3-3 3 3M15 7l3-3 3 3",
  failed: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 8v5m0 3v.1",
  elapsed: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3 2",
  forward: "M5 12h14m-5-5 5 5-5 5",
  sorter: "M8 4v16M4 8l4-4 4 4m4-4v16m-4-4 4 4 4-4",
  account: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0z",
  folder: "M3 7.5V6a2 2 0 0 1 2-2h5l2 2.5h7a2 2 0 0 1 2 2v9.5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7.5zM3 10h18",
  file: "M6 3h8l5 5v13H5V4a1 1 0 0 1 1-1ZM14 3v6h5M8 13h8m-8 4h5",
  log: "M4 10a8.5 8.5 0 1 1 1 7M4 5v5h5M12 7.5V12l3 2",
  search: "M17 10.5A6.5 6.5 0 1 1 4 10.5a6.5 6.5 0 0 1 13 0ZM15.3 15.3 21 21",
  plus: "M12 5v14M5 12h14",
  refresh: "M3.5 10a8.7 8.7 0 0 1 14.9-4.1L21 9M21 3v6h-6M20.5 14a8.7 8.7 0 0 1-14.9 4.1L3 15m0 6v-6h6",
  terminal: "M5 4h14a2.5 2.5 0 0 1 2.5 2.5v11A2.5 2.5 0 0 1 19 20H5a2.5 2.5 0 0 1-2.5-2.5v-11A2.5 2.5 0 0 1 5 4ZM6.5 9l3 3-3 3M13 15h4",
  cube: "M12 2.3 21 7v10l-9 4.9L3 17V7L12 2.3ZM3 7l9 5 9-5m-9 5v9.5M7.4 4.7l9 4.8",
  mind: "M9 17.5c0-2.8-4.3-3.4-4.3-8.3a7.3 7.3 0 1 1 14.6 0c0 4.9-4.3 5.5-4.3 8.3H9Zm1 4h4M12 17v-5l-2.5-2.5M12 12l2.5-2.5",
  globe: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0Zm-5.4 0a4.1 9.5 0 1 1-8.2 0 4.1 9.5 0 1 1 8.2 0ZM3.5 8.5h17m-17 7h17",
  copy: "M11 8.5h7.5A2.5 2.5 0 0 1 21 11v8a2.5 2.5 0 0 1-2.5 2.5H11A2.5 2.5 0 0 1 8.5 19v-8A2.5 2.5 0 0 1 11 8.5ZM15 5v-.5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h.5",
  key: "M13.3 14a6 6 0 1 0-3.5-3.4L3 17.5V21h4v-2h2v-2h1.5ZM16.8 7.1h.4",
  usage: "M4 19V9m8 10V4m8 15v-7",
  trash: "M3.5 6h17M9 6V3h6v3M6 6l1.1 14a1 1 0 0 0 1 .9h7.8a1 1 0 0 0 1-.9L18 6m-8 4 .3 7m3.7-7-.3 7",
  close: "m6 6 12 12M18 6 6 18",
  check: "m5 12.5 4.6 4.6L19 7.5",
  warn: "M10.3 4 2.6 17.3a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4a2 2 0 0 0-3.4 0ZM12 9.5v4m0 3v.1",
  chat: "M4 5h16v12H9.5L5 20.5V17H4z",
  attach: "m21 11.3-9 9a5.8 5.8 0 0 1-8.2-8.2l9-9a3.9 3.9 0 0 1 5.5 5.5l-9 9a1.9 1.9 0 0 1-2.7-2.7l8.3-8.3",
  image: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM10 9.5a1.6 1.6 0 1 1-3.2 0 1.6 1.6 0 0 1 3.2 0ZM21 15.5l-4.6-4.6L7 20",
  paste: "M9 4H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2h-2M10 2.5h4a1 1 0 0 1 1 1V5a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1Z",
  compose: "M11 4.5H6.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V13M17.9 3.7a1.7 1.7 0 0 1 2.4 2.4l-8 8-3.2.8.8-3.2z",
  right: "m9 5 7 7-7 7",
  back: "m10 5-7 7 7 7M3 12h18",
  send: "M12 20V4m-7 7 7-7 7 7",
  down: "M12 4v16m-7-7 7 7 7-7",
  edit: "m13.5 6.5 4 4m-14 10 4.5-.8L20.3 7.4a2.8 2.8 0 0 0-4-4L4.2 15.7z",
  settings:
    "m10 2-.5 2.6-2.1 1.2L5 5 2.8 8.7l2 1.8v2.9l-2 1.8L5 19l2.4-.9 2.1 1.3L10 22h4l.5-2.6 2.1-1.3 2.4.9 2.2-3.8-2-1.8v-2.9l2-1.8L19 5l-2.4.8-2.1-1.2L14 2zM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z",
  agents: "M12 7V4m-2 0h4M5 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM8 12v2m8-2v2M1 12v3m22-3v3",
  groups: "M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20a7 6 0 0 1 14 0M16 4a4 4 0 0 1 0 8m1.6 2A6.5 6.5 0 0 1 22 20",
  models: "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h6m4 0h8M11 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM17 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM13 18a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
  appearance: "M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM12 17v3M8 21h8M7 8h4",
  permissions: "M7 10V7a5 5 0 0 1 10 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 14v3",
  data: "M20 6c0 4-16 4-16 0s16-4 16 0ZM4 6v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0",
  rules: "m12 3 8 3v6c0 5-5 8-8 9-3-1-8-4-8-9V6l8-3Zm-4 9 2.5 2.5L16 9",
  about: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 11v5m0-8v.1",
  update: "M12 3v12M7 10l5 5 5-5M4 15v5h16v-5",
  upload: "M12 3v12M7 8l5-5 5 5M4 15v5h16v-5",
  expand: "M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5",
  collapse: "M4 9h5V4m6 0v5h5M4 15h5v5m6 0v-5h5",
};

export function WorkspaceIcon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      className="workspace-icon"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      strokeWidth="1.75"
      stroke="currentColor"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
