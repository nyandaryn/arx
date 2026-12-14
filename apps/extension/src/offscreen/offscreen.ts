/** Offscreen document: the only place the worker can write to the clipboard from. */

const WORKER_URL = chrome.runtime.getURL('background.js');

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Only the service worker writes the clipboard; content scripts share the extension id, not its URL.
  if (sender.id !== chrome.runtime.id || sender.url !== WORKER_URL) return;
  if (message?.target !== 'offscreen' || message.type !== 'copy') return;
  const text = String(message.text ?? '');
  const onCopy = (e: ClipboardEvent) => {
    e.clipboardData?.setData('text/plain', text);
    e.preventDefault();
  };
  document.addEventListener('copy', onCopy);
  try {
    document.execCommand('copy');
  } finally {
    document.removeEventListener('copy', onCopy);
  }
  sendResponse(true);
});
