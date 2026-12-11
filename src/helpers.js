function positiveInt(value, fallback = 0) {
  const number = Number.parseInt(value, 10);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function safeRedirect(res, target) {
  res.redirect(303, target);
}

module.exports = { positiveInt, escapeHtml, safeRedirect };
