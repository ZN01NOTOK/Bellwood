// a click opens the screen named in data-go, as on the canvas
document.addEventListener('click', (e) => {
  const to = e.target.closest('[data-go]');
  if (to) location.href = to.dataset.go + '.html';
});
