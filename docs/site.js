const menu = document.querySelector('.menu');
menu.hidden = false;
const setOpen = (open) => menu.setAttribute('aria-expanded', String(open));
menu.addEventListener('click', () => setOpen(menu.getAttribute('aria-expanded') !== 'true'));
document.addEventListener('click', (event) => {
  if (!menu.contains(event.target)) setOpen(false);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') {
    setOpen(false);
    menu.focus();
  }
});

const message = document.querySelector('.feedback');
const uk = document.documentElement.lang === 'uk';
let timer;
for (const button of document.querySelectorAll('[data-copy]')) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    const source = document.getElementById(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(source.textContent);
      message.textContent = uk ? 'Скопійовано' : 'Copied to clipboard';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      message.textContent = uk ? 'Скопіюйте виділений текст' : 'Copy the selected text manually';
    }
    clearTimeout(timer);
    timer = setTimeout(() => {
      message.textContent = '';
    }, 2600);
  });
}
