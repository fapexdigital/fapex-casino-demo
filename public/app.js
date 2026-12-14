/* Casino Demo — UI local (sin frameworks ni CDN).
   Solo comportamiento de presentación: menú móvil y carrusel "Populares". */
(function () {
  var toggle = document.querySelector('.nav-toggle');
  var menu = document.getElementById('mobile-menu');

  function setMenu(open) {
    if (!toggle || !menu) return;
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.setAttribute('aria-label', open ? 'Cerrar menú' : 'Abrir menú');
    menu.hidden = !open;
    document.body.classList.toggle('menu-open', open);
  }

  if (toggle && menu) {
    toggle.addEventListener('click', function () {
      setMenu(menu.hidden);
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !menu.hidden) {
        setMenu(false);
        toggle.focus();
      }
    });
    // Si se pasa a desktop con el menú abierto, se cierra solo.
    var mq = window.matchMedia('(min-width: 961px)');
    var onChange = function (e) {
      if (e.matches) setMenu(false);
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  }

  // Carrusel horizontal de "Populares".
  var railButtons = Array.prototype.slice.call(document.querySelectorAll('[data-rail-btn]'));
  railButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      var rail = document.getElementById(btn.getAttribute('data-rail-btn'));
      if (!rail) return;
      var step = Math.max(280, Math.round(rail.clientWidth * 0.8));
      rail.scrollBy({ left: btn.dataset.dir === 'prev' ? -step : step, behavior: 'smooth' });
    });
  });
})();
