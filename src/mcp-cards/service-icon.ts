const marks = new Map(Object.entries({
  Notion: '<path d="M2 4 16 2.8 22 6.7 22 20.5 7 22 2 18Z" fill="white" stroke="#171717" stroke-width="1.6"/><path d="M2 4 7 8 22 6.7M7 8v14" fill="none" stroke="#171717" stroke-width="1.5"/><path d="m9 10 3.4-.3 4.8 6.2V10l-1.1-.1V9l3.6-.3v1l-1.2.4v8.7l-1.9.2-5-6.6v6.1l1.3.1v.9l-3.8.3V19l1-.4v-7.5l-1.1-.3Z" fill="#171717"/>',
  Drive: '<path d="M1 16.2 9 2.5h6L6.9 16.2Z" fill="#16a762"/><path fill="#f7b900" d="M9 2.5h6l8 13.7h-6z"/><path fill="#4184ef" d="M1 16.2h22l-3 5.2H4z"/><path fill="#166d42" d="M1 16.2h6l-3 5.2Z"/><path fill="#cc4438" d="M17 16.2h6l-3 5.2Z"/><path fill="#188539" d="M9 2.5h6l-3 5.2Z"/>',
  GitHub: '<path fill="currentColor" d="M12 1.5a10.7 10.7 0 0 0-3.4 20.8c.6.1.8-.2.8-.5v-2c-3.1.6-3.8-1.3-3.8-1.3-.5-1.3-1.2-1.6-1.2-1.6-1-.7.1-.7.1-.7 1.1.1 1.7 1.2 1.7 1.2 1 1.7 2.5 1.2 3.2.9.1-.7.4-1.2.7-1.5-2.5-.3-5-1.3-5-5.4 0-1.2.4-2.2 1.1-2.9-.1-.3-.5-1.5.1-3 0 0 .9-.3 3 1.1a10.2 10.2 0 0 1 5.5 0c2.1-1.4 3-1.1 3-1.1.6 1.5.2 2.7.1 3 .7.7 1.1 1.7 1.1 2.9 0 4.1-2.5 5.1-5 5.4.4.4.8 1.1.8 2.1v3c0 .3.2.6.8.5A10.7 10.7 0 0 0 12 1.5Z"/>',
  PagerDuty: '<path fill="#19ad63" d="M5 2h8a6.5 6.5 0 1 1 0 13H5zm4 3.4v6.2h4a3.1 3.1 0 1 0 0-6.2ZM5 17h4v5H5Z"/>',
  Slack: '<path fill="#36c5f0" d="M9 11H3a2 2 0 0 1 0-4h6a2 2 0 0 1 0 4M7 3a2 2 0 1 1 4 0v2H9a2 2 0 0 1-2-2"/><path fill="#2eb67d" d="M13 9V3a2 2 0 1 1 4 0v6a2 2 0 1 1-4 0m8-2a2 2 0 1 1 0 4h-2V9a2 2 0 0 1 2-2"/><path fill="#ecb22e" d="M15 13h6a2 2 0 1 1 0 4h-6a2 2 0 1 1 0-4m2 8a2 2 0 1 1-4 0v-2h2a2 2 0 0 1 2 2"/><path fill="#e01e5a" d="M11 15v6a2 2 0 1 1-4 0v-6a2 2 0 0 1 4 0m-8 2a2 2 0 1 1 0-4h2v2a2 2 0 0 1-2 2"/>'
}));

/** The markup is fixed. A provider can choose no image or URL. */
export function serviceIcon(name: string) {
  const mark = marks.get(name);
  if (!mark) return;
  const holder = document.createElement('span');
  holder.className = 'service-icon';
  holder.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${mark}</svg>`;
  return holder;
}
