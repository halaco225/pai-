// The one list of modules for every page's left rail. Each page used to carry
// its own hand-copied list and they drifted: FRS showed two modules, Velocity
// four, Tracker and Auditor none. A new module is added here and nowhere else.
//
// A page with its own sidebar puts <div data-pai-nav></div> where the links go
// (the attribute's value is the link class, when it is not nav-item). A page
// with no sidebar at all puts data-pai-rail on <body> and gets one built.
(function () {
  var MODULES = [
    // href, label, icon, other paths that are the same module
    ['/intel', 'Daily Intel', '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>', ['/daily-intel']],
    ['/velocity', 'Velocity', '<polyline points="13 17 18 12 13 7"/><polyline points="6 17 11 12 6 7"/>'],
    ['/tracker', '1:1 Tracker', '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>'],
    ['/audits', 'Auditor', '<path d="M9 2h6a2 2 0 0 1 2 2v1h2a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h2V4a2 2 0 0 1 2-2z"/><path d="M9 13l2 2 4-4"/>'],
    ['/frs', 'FRS Review', '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>'],
    ['/labor', 'Labor', '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'],
    ['/aop', 'AOP Tracker', '<path d="M12 2l3 7h7l-5.5 4.5 2 7.5L12 16.5 5.5 21l2-7.5L2 9h7z"/>'],
    // P&L Analyzer and Weekly Recap are both reached through Recap Builder.
    ['/recap-builder', 'Recap Builder', '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>', ['/pl-analyzer', '/weekly-recap']]
  ];
  var DASH_ICON = '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>';

  var here = location.pathname.replace(/\.html$/, '').replace(/\/+$/, '') || '/';

  function link(m, cls) {
    var on = m[0] === here || (m[3] || []).indexOf(here) !== -1;
    return '<a href="' + m[0] + '" class="' + cls + (on ? ' active' : '') + '" style="text-decoration:none">' +
      '<svg class="nav-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0">' + m[2] + '</svg>' +
      m[1] + '</a>';
  }
  function links(cls) {
    return MODULES.map(function (m) { return link(m, cls); }).join('');
  }

  document.querySelectorAll('[data-pai-nav]').forEach(function (el) {
    el.innerHTML = links(el.getAttribute('data-pai-nav') || 'nav-item');
  });

  if (document.body && document.body.hasAttribute('data-pai-rail') && !document.querySelector('.pai-rail')) {
    var css = document.createElement('style');
    css.textContent =
      '.pai-rail{position:fixed;top:0;left:0;bottom:0;width:190px;background:#101216;border-right:1px solid rgba(255,255,255,.08);padding:14px 8px;overflow-y:auto;z-index:250}' +
      '.pai-rail-label{font-size:9px;letter-spacing:3px;text-transform:uppercase;color:#6b7280;padding:0 10px;margin:16px 0 6px}' +
      '.pai-rail-item{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px;color:#9ca3af;font-size:13px;font-weight:500}' +
      '.pai-rail-item:hover{background:rgba(255,255,255,.06);color:#fff}' +
      '.pai-rail-item.active{background:rgba(229,72,77,.14);color:#e5484d}' +
      'body[data-pai-rail]{padding-left:190px}' +
      // A phone has no room for a rail; the page's own "← Dashboard" link stays.
      '@media (max-width:900px){.pai-rail{display:none}body[data-pai-rail]{padding-left:0}}' +
      '@media print{.pai-rail{display:none}body[data-pai-rail]{padding-left:0}}';
    document.head.appendChild(css);

    var rail = document.createElement('aside');
    rail.className = 'pai-rail';
    rail.innerHTML =
      link(['/dashboard', 'Dashboard', DASH_ICON], 'pai-rail-item') +
      '<div class="pai-rail-label">Modules</div>' + links('pai-rail-item');
    document.body.insertBefore(rail, document.body.firstChild);
  }
})();
