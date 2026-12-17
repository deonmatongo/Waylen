/**
 * Progressive enhancement only.
 *
 * Every page works with JavaScript disabled: forms are real form posts,
 * navigation is real links. This file adds the mobile menu toggles and a few
 * conveniences on top. Nothing here is load-bearing.
 */
(function () {
  'use strict';

  /** Mobile navigation + dropdown sub-menus on the public site. */
  function initPublicNav() {
    var toggle = document.querySelector('[data-nav-toggle]');
    var nav = document.getElementById('site-nav');
    if (!toggle || !nav) return;

    toggle.addEventListener('click', function () {
      var isOpen = nav.classList.toggle('is-open');
      toggle.setAttribute('aria-expanded', String(isOpen));
    });

    // Dropdown trigger buttons (items with children)
    nav.querySelectorAll('.site-nav__link--trigger').forEach(function (trigger) {
      var item = trigger.closest('.site-nav__item--has-dropdown');
      if (!item) return;

      trigger.addEventListener('click', function () {
        var isOpen = item.classList.toggle('is-open');
        trigger.setAttribute('aria-expanded', String(isOpen));
        // Close sibling dropdowns
        nav.querySelectorAll('.site-nav__item--has-dropdown').forEach(function (sibling) {
          if (sibling !== item) {
            sibling.classList.remove('is-open');
            var sibTrigger = sibling.querySelector('.site-nav__link--trigger');
            if (sibTrigger) sibTrigger.setAttribute('aria-expanded', 'false');
          }
        });
      });
    });

    // Close all dropdowns on Escape
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        if (nav.classList.contains('is-open')) {
          nav.classList.remove('is-open');
          toggle.setAttribute('aria-expanded', 'false');
          toggle.focus();
        }
        nav.querySelectorAll('.site-nav__item--has-dropdown.is-open').forEach(function (item) {
          item.classList.remove('is-open');
          var t = item.querySelector('.site-nav__link--trigger');
          if (t) { t.setAttribute('aria-expanded', 'false'); t.focus(); }
        });
      }
    });

    // Close dropdown when clicking outside on desktop
    document.addEventListener('click', function (event) {
      if (!nav.contains(event.target)) {
        nav.querySelectorAll('.site-nav__item--has-dropdown.is-open').forEach(function (item) {
          item.classList.remove('is-open');
          var t = item.querySelector('.site-nav__link--trigger');
          if (t) t.setAttribute('aria-expanded', 'false');
        });
      }
    });
  }

  /**
   * Sidebar toggle in the portal and back-office shells (below 768px the
   * sidebar is hidden until opened). Opening moves focus to the first link
   * in the menu; Escape or the toggle closes it and returns focus to the
   * toggle; aria-expanded always mirrors the state, including when the
   * viewport grows past the breakpoint and the sidebar becomes permanent.
   */
  function initAppSidebar() {
    var toggle = document.querySelector('[data-sidebar-toggle]');
    var sidebar = document.getElementById('app-sidebar');
    if (!toggle || !sidebar) return;

    var desktop = window.matchMedia('(min-width: 768px)');

    function setOpen(isOpen, moveFocus) {
      sidebar.classList.toggle('is-open', isOpen);
      toggle.setAttribute('aria-expanded', String(isOpen));
      if (!moveFocus) return;
      if (isOpen) {
        var first = sidebar.querySelector('a[href], button:not([disabled])');
        if (first) first.focus();
      } else {
        toggle.focus();
      }
    }

    toggle.addEventListener('click', function () {
      setOpen(!sidebar.classList.contains('is-open'), true);
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && sidebar.classList.contains('is-open') && !desktop.matches) {
        setOpen(false, true);
      }
    });

    var onBreakpoint = function () {
      if (desktop.matches) setOpen(false, false);
    };
    if (desktop.addEventListener) desktop.addEventListener('change', onBreakpoint);
    else if (desktop.addListener) desktop.addListener(onBreakpoint);
  }

  /**
   * Topbar account disclosure (portal-topbar.ejs and admin-topbar.ejs) —
   * same trigger/outside-click/Escape idiom as `initPublicNav`'s dropdowns.
   */
  function initPortalUserMenu() {
    var trigger = document.querySelector('[data-user-menu-trigger]');
    var wrapper = document.getElementById('app-topbar-user');
    if (!trigger || !wrapper) return;

    function close() {
      wrapper.classList.remove('is-open');
      trigger.setAttribute('aria-expanded', 'false');
    }

    trigger.addEventListener('click', function (event) {
      event.stopPropagation();
      var isOpen = wrapper.classList.toggle('is-open');
      trigger.setAttribute('aria-expanded', String(isOpen));
    });

    document.addEventListener('click', function (event) {
      if (!wrapper.contains(event.target)) close();
    });

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && wrapper.classList.contains('is-open')) {
        close();
        trigger.focus();
      }
    });

    // Tabbing past the last item closes the panel rather than leaving it
    // open over the page with focus elsewhere.
    wrapper.addEventListener('focusout', function (event) {
      if (event.relatedTarget && !wrapper.contains(event.relatedTarget)) close();
    });
  }

  /**
   * Safety net for the .table-scroll pattern: a scrollable region must be
   * keyboard-focusable and named (axe scrollable-region-focusable). Views
   * should set role/tabindex/aria-label themselves; this fills in any that
   * don't, naming the region from the table caption or nearest heading.
   */
  function initTableScroll() {
    document.querySelectorAll('.table-scroll').forEach(function (region) {
      if (!region.hasAttribute('tabindex')) region.setAttribute('tabindex', '0');
      if (!region.hasAttribute('role')) region.setAttribute('role', 'region');
      if (!region.hasAttribute('aria-label') && !region.hasAttribute('aria-labelledby')) {
        var caption = region.querySelector('caption');
        var heading = null;
        for (var el = region.previousElementSibling; el && !heading; el = el.previousElementSibling) {
          if (/^H[1-6]$/.test(el.tagName)) heading = el;
        }
        var name = (caption || heading || {}).textContent;
        region.setAttribute('aria-label', name ? name.trim() : 'Table');
      }
    });
  }

  /** Copy-to-clipboard button on the portal's "Refer a friend" page. */
  function initReferralCopy() {
    var button = document.querySelector('[data-copy-referral]');
    var input = document.querySelector('[data-referral-link]');
    if (!button || !input) return;

    button.addEventListener('click', function () {
      var restoreText = button.textContent;
      navigator.clipboard.writeText(input.value).then(function () {
        button.textContent = 'Copied!';
        window.setTimeout(function () {
          button.textContent = restoreText;
        }, 1800);
      }).catch(function () {
        input.select();
      });
    });
  }

  /**
   * Guards against double submission — a second click on "Upload" or "Record
   * payment" would otherwise create a duplicate record.
   */
  function initSubmitGuards() {
    document.querySelectorAll('form').forEach(function (form) {
      form.addEventListener('submit', function () {
        var button = form.querySelector('button[type="submit"]');
        if (!button || button.disabled) return;

        // Deferred so the button is not disabled before the browser has
        // serialised it as part of the submission.
        window.setTimeout(function () {
          button.disabled = true;
          button.dataset.originalText = button.textContent;
          button.textContent = 'Working…';
        }, 0);
      });
    });
  }

  /**
   * Client-side upload size checks, so a student finds out before the
   * upload rather than after. On Vercel a request body over 4.5 MB is
   * rejected with a bare 413 before the app runs, losing the form; the
   * server still enforces its own limits regardless.
   *
   * Applies to every form with a file input. The form's
   * `data-max-total-bytes` (default 4 MB, headroom under 4.5 MB for the
   * other fields) caps the combined size of all selected files;
   * `data-max-file-bytes`, when present, caps each file. A failure blocks
   * the submit, writes a .field__error linked to the input with
   * aria-describedby, sets aria-invalid and focuses the input.
   */
  function initUploadLimits() {
    var DEFAULT_MAX_TOTAL = 4 * 1024 * 1024;
    var uid = 0;

    function mb(bytes) {
      var value = bytes / 1024 / 1024;
      return (value >= 10 || value === Math.round(value) ? Math.round(value) : value.toFixed(1)) + ' MB';
    }

    function readLimit(form, name, fallback) {
      var raw = form.getAttribute(name);
      var value = raw ? parseInt(raw, 10) : NaN;
      return isFinite(value) && value > 0 ? value : fallback;
    }

    function setError(input, text) {
      var container = input.closest('.field') || input.parentElement;
      var existing = container.querySelector('[data-upload-error]');
      if (!text) {
        if (existing) {
          var ids = (input.getAttribute('aria-describedby') || '').split(/\s+/).filter(function (id) {
            return id && id !== existing.id;
          });
          if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
          else input.removeAttribute('aria-describedby');
          existing.remove();
          input.removeAttribute('aria-invalid');
        }
        return;
      }
      if (!existing) {
        existing = document.createElement('p');
        existing.className = 'field__error';
        existing.setAttribute('data-upload-error', '');
        existing.id = (input.id || 'upload-' + ++uid) + '-size-error';
        container.appendChild(existing);
        var describedBy = (input.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
        describedBy.push(existing.id);
        input.setAttribute('aria-describedby', describedBy.join(' '));
      }
      existing.textContent = text;
      input.setAttribute('aria-invalid', 'true');
    }

    /** Returns the first offending input, after updating every error message. */
    function check(form) {
      var inputs = form.querySelectorAll('input[type="file"]');
      var maxTotal = readLimit(form, 'data-max-total-bytes', DEFAULT_MAX_TOTAL);
      var maxFile = readLimit(form, 'data-max-file-bytes', 0);
      var total = 0;
      var count = 0;
      var firstBad = null;

      inputs.forEach(function (input) {
        var tooBig = null;
        Array.prototype.forEach.call(input.files || [], function (file) {
          total += file.size;
          count += 1;
          if (maxFile && file.size > maxFile && !tooBig) tooBig = file;
        });
        if (tooBig) {
          setError(input, tooBig.name + ' is ' + mb(tooBig.size) + '; the limit is ' + mb(maxFile) +
            ' per file. Please compress it and try again.');
          if (!firstBad) firstBad = input;
        } else {
          setError(input, '');
        }
      });

      if (!firstBad && total > maxTotal) {
        var target = Array.prototype.find.call(inputs, function (input) {
          return input.files && input.files.length;
        }) || inputs[0];
        setError(target, (count > 1 ? 'These files add up to ' : 'This file is ') + mb(total) +
          '; the most you can upload at once is ' + mb(maxTotal) + '.' +
          (count > 1 ? ' Upload them in smaller groups.' : ' Please compress it and try again.'));
        firstBad = target;
      }
      return firstBad;
    }

    document.querySelectorAll('form').forEach(function (form) {
      if (!form.querySelector('input[type="file"]')) return;

      form.addEventListener('change', function (event) {
        if (event.target && event.target.type === 'file') check(form);
      });

      form.addEventListener('submit', function (event) {
        var bad = check(form);
        if (!bad) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        bad.focus();
      });
    });
  }

  /**
   * Flash messages stay until dismissed — a timed fade (the old 6s) is too
   * quick for some readers (WCAG 2.2.1). The dismiss button is hidden in the
   * markup so it only appears when this script can make it work.
   */
  function initFlashDismiss() {
    document.querySelectorAll('[data-flash-dismiss]').forEach(function (button) {
      button.hidden = false;
      button.addEventListener('click', function () {
        var message = button.closest('.flash');
        if (!message) return;
        var stack = message.parentElement;
        message.remove();
        var nextButton = stack && stack.querySelector('[data-flash-dismiss]');
        if (nextButton) {
          nextButton.focus();
          return;
        }
        if (stack && !stack.children.length) stack.remove();
        var main = document.getElementById('main');
        if (main) {
          if (!main.hasAttribute('tabindex')) main.setAttribute('tabindex', '-1');
          main.focus();
        }
      });
    });
  }

  /**
   * Inline client-side validation messages.
   *
   * Selects are native, styled <select class="field__select"> elements: a
   * scripted listbox replacement used to hide the real control (tabindex=-1,
   * aria-hidden), so a `required` select with an empty default blocked the
   * submit with no visible message and its trigger was named from the `name`
   * attribute instead of the <label>. The native control gets labelling,
   * keyboard support, type-ahead and the platform picker on mobile for free.
   *
   * On top of the browser's own validation bubble, this writes the message
   * next to the field (`.field__error`), marks the control aria-invalid and
   * links the message with aria-describedby, and moves focus to the first
   * invalid control. Cleared as soon as the value becomes valid.
   */
  function initClientValidation() {
    var uid = 0;

    function messageFor(control) {
      var field = control.closest('.field');
      if (!field) return null;
      var existing = field.querySelector('[data-client-error]');
      if (existing) return existing;
      var message = document.createElement('p');
      message.className = 'field__error';
      message.setAttribute('data-client-error', '');
      message.id = (control.id || 'field-' + ++uid) + '-client-error';
      field.appendChild(message);
      return message;
    }

    function describe(control, id, add) {
      var ids = (control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
      ids = ids.filter(function (existing) { return existing !== id; });
      if (add) ids.push(id);
      if (ids.length) control.setAttribute('aria-describedby', ids.join(' '));
      else control.removeAttribute('aria-describedby');
    }

    function clear(control) {
      var field = control.closest('.field');
      var message = field && field.querySelector('[data-client-error]');
      if (!message) return;
      describe(control, message.id, false);
      message.remove();
      if (!field.querySelector('.field__error')) control.removeAttribute('aria-invalid');
    }

    var focusedThisSubmit = false;

    document.addEventListener('invalid', function (event) {
      var control = event.target;
      if (!control || !control.closest) return;
      var message = messageFor(control);
      if (message) {
        message.textContent = control.validationMessage;
        describe(control, message.id, true);
      }
      control.setAttribute('aria-invalid', 'true');
      if (!focusedThisSubmit) {
        focusedThisSubmit = true;
        control.focus();
        window.setTimeout(function () { focusedThisSubmit = false; }, 0);
      }
    }, true);

    function onEdit(event) {
      var control = event.target;
      if (control && control.validity && control.validity.valid && control.closest) clear(control);
    }
    document.addEventListener('input', onEdit, true);
    document.addEventListener('change', onEdit, true);
  }

  /**
   * Appointment slot picker (partials/slot-picker.ejs): reveals the "Date"
   * select and shows one day's times at a time. The radios lose `required`
   * while some days are hidden — a browser cannot focus a hidden invalid
   * control and would block the submit silently — so the check is done here
   * with a visible message instead.
   */
  function initSlotPickers() {
    document.querySelectorAll('[data-slot-picker]').forEach(function (picker) {
      var days = picker.querySelectorAll('[data-slot-day]');
      var filter = picker.querySelector('[data-slot-day-filter]');
      var select = picker.querySelector('[data-slot-day-select]');
      var error = picker.querySelector('[data-slot-error]');
      var summary = picker.querySelector('[data-slot-selected]');
      var form = picker.closest('form');
      if (days.length < 2 || !filter || !select || !form) return;

      var radios = picker.querySelectorAll('input[type="radio"]');
      radios.forEach(function (radio) { radio.required = false; });
      filter.hidden = false;

      function show(key) {
        days.forEach(function (day) { day.hidden = day.getAttribute('data-slot-day') !== key; });
      }

      // "Selected: Tuesday 20 October, 10:00" — a live region, so the choice
      // (or its clearing) is visible and announced.
      function updateSummary() {
        if (!summary) return;
        var current = picker.querySelector('input[type="radio"]:checked');
        if (!current) {
          summary.textContent = 'No time selected yet.';
          return;
        }
        var day = current.closest('[data-slot-day]');
        var dateLabel = day.querySelector('.slot-picker__date');
        var timeLabel = current.parentElement.querySelector('span');
        summary.textContent = 'Selected: ' + (dateLabel ? dateLabel.textContent.trim() : '') +
          (timeLabel ? ', ' + timeLabel.textContent.trim() : '');
      }

      var checked = picker.querySelector('input[type="radio"]:checked');
      var initial = checked ? checked.closest('[data-slot-day]') : days[0];
      select.value = initial.getAttribute('data-slot-day');
      show(select.value);
      if (summary) summary.hidden = false;
      updateSummary();

      // Switching day clears a time picked on another day: a hidden but
      // still-checked radio would otherwise be submitted with nothing visible.
      select.addEventListener('change', function () {
        show(select.value);
        radios.forEach(function (radio) {
          if (radio.checked && radio.closest('[data-slot-day]').hidden) radio.checked = false;
        });
        updateSummary();
      });

      picker.addEventListener('change', function (event) {
        if (event.target.name !== 'startsAt') return;
        updateSummary();
        if (error) {
          error.hidden = true;
          error.textContent = '';
        }
      });

      form.addEventListener('submit', function (event) {
        if (picker.querySelector('input[type="radio"]:checked')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (error) {
          error.textContent = 'Please choose a date and a time for your appointment.';
          error.hidden = false;
        }
        var firstVisible = Array.prototype.find.call(radios, function (radio) {
          return !radio.closest('[data-slot-day]').hidden;
        });
        (firstVisible || select).focus();
      });
    });
  }

  /** Fade+lift each top-level content block into view on first scroll past it. */
  function initScrollReveal() {
    var containers = document.querySelectorAll('.site__main, .app__main');
    if (!containers.length) return;

    var targets = [];
    containers.forEach(function (container) {
      Array.prototype.forEach.call(container.children, function (child, i) {
        if (child.classList.contains('flash-stack')) return;
        child.classList.add('reveal');
        child.style.setProperty('--reveal-delay', Math.min(i, 6) * 60 + 'ms');
        targets.push(child);
      });
    });
    if (!targets.length) return;

    var prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced || !('IntersectionObserver' in window)) {
      targets.forEach(function (el) { el.classList.add('is-visible'); });
      return;
    }

    document.documentElement.setAttribute('data-motion-ready', '');
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });
    targets.forEach(function (el) { io.observe(el); });
  }

  /**
   * Loops the "Live client dashboard" mockup's application-progress stages so
   * the panel reads as active rather than a static screenshot. Purely
   * decorative (the panel is aria-hidden) — never touches real data.
   */
  function initHeroJourney() {
    var stages = document.querySelectorAll('.cp-journey__stage');
    if (stages.length < 2) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    var startIndex = Array.prototype.findIndex.call(stages, function (stage) {
      return stage.classList.contains('cp-journey__stage--active');
    });
    if (startIndex === -1) return;

    var sequence = [];
    for (var i = startIndex; i < stages.length; i++) sequence.push(i);
    sequence.push(null); // every stage complete — hold here briefly before looping

    var step = 0;
    function render(activeIndex) {
      stages.forEach(function (stage, i) {
        stage.classList.remove('cp-journey__stage--active');
        stage.classList.toggle('cp-journey__stage--done', activeIndex === null || i < activeIndex);
        if (i === activeIndex) stage.classList.add('cp-journey__stage--active');
      });
    }

    setInterval(function () {
      step = (step + 1) % sequence.length;
      render(sequence[step]);
    }, 2600);
  }

  /** Safety net for browsers that ignore the `autoplay` attribute on first paint. */
  function initHeroVideo() {
    var video = document.querySelector('.cp-hero__video');
    if (!video) return;
    // Respect reduced-motion: leave the poster frame showing and never play.
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      video.removeAttribute('autoplay');
      video.pause();
      return;
    }
    var start = function () {
      if (!video.paused) return;
      var attempt = video.play();
      if (attempt && typeof attempt.catch === 'function') attempt.catch(function () {});
    };
    start();
    video.addEventListener('loadeddata', start);
    video.addEventListener('canplay', start);
  }

/**
   * Cookie consent. Shown once per browser until a real choice is recorded —
   * "Accept all" / "Necessary only" / a saved custom preference all write a
   * JSON record (`{necessary, analytics, decidedAt}`) to localStorage, not
   * just a dismissed flag. There is no analytics integration to gate yet, but
   * any that gets added later should read `cookieConsent().analytics` before
   * loading, so this UI never needs rebuilding to become "real".
   */
  var COOKIE_CONSENT_KEY = 'waylen-cookie-consent';

  function readCookieConsent() {
    try {
      var raw = window.localStorage.getItem(COOKIE_CONSENT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (err) {
      return null; // Private browsing, corrupted value, storage disabled, etc.
    }
  }

  function writeCookieConsent(analytics) {
    var record = { necessary: true, analytics: Boolean(analytics), decidedAt: Date.now() };
    try {
      window.localStorage.setItem(COOKIE_CONSENT_KEY, JSON.stringify(record));
    } catch (err) {
      /* Can't persist — the banner will just show again next visit. */
    }
    return record;
  }

  function initCookieBanner() {
    var banner = document.querySelector('[data-cookie-banner]');
    if (!banner) return;

    // First visit shows the banner; afterwards it is reopened on demand from
    // the footer's "Cookie settings" button.
    var root = document.documentElement;

    // Reserve the banner's height at the bottom of the page while it is
    // open (see .has-cookie-banner in the CSS) so nothing stays stuck
    // behind it; cleared again when the banner closes.
    function syncOffset() {
      if (banner.hidden) {
        root.classList.remove('has-cookie-banner');
        root.style.removeProperty('--cookie-banner-offset');
        return;
      }
      var gap = window.innerHeight - banner.getBoundingClientRect().bottom;
      root.style.setProperty('--cookie-banner-offset', Math.ceil(banner.offsetHeight + Math.max(gap, 0)) + 'px');
      root.classList.add('has-cookie-banner');
    }

    if (window.ResizeObserver) new ResizeObserver(syncOffset).observe(banner);
    window.addEventListener('resize', syncOffset);

    // WCAG 2.4.11 Focus Not Obscured: browsers don't scroll a focused field
    // that is already "in the viewport" but sits behind this fixed banner,
    // so nudge the page until the field clears the banner's top edge.
    document.addEventListener('focusin', function (event) {
      var el = event.target;
      if (banner.hidden || banner.contains(el) || !el.getBoundingClientRect) return;
      var r = el.getBoundingClientRect();
      var b = banner.getBoundingClientRect();
      var overlapsX = r.right > b.left && r.left < b.right;
      if (overlapsX && r.bottom > b.top) {
        // 'instant': html has scroll-behavior: smooth, and focus must not lag.
        window.scrollBy({ top: r.bottom - b.top + 16, behavior: 'instant' });
      }
    });

    if (!readCookieConsent()) banner.hidden = false;
    syncOffset();

    var prefsPanel = banner.querySelector('[data-cookie-prefs]');
    var manageButton = banner.querySelector('[data-cookie-manage]');
    var analyticsToggle = banner.querySelector('[data-cookie-analytics]');

    function closeBanner() {
      banner.hidden = true;
      syncOffset();
    }

    if (manageButton && prefsPanel) {
      manageButton.addEventListener('click', function () {
        var willOpen = prefsPanel.hidden;
        prefsPanel.hidden = !willOpen;
        manageButton.setAttribute('aria-expanded', String(willOpen));
      });
    }

    var acceptAllButton = banner.querySelector('[data-cookie-accept-all]');
    if (acceptAllButton) {
      acceptAllButton.addEventListener('click', function () {
        writeCookieConsent(true);
        closeBanner();
      });
    }

    var necessaryOnlyButton = banner.querySelector('[data-cookie-necessary-only]');
    if (necessaryOnlyButton) {
      necessaryOnlyButton.addEventListener('click', function () {
        writeCookieConsent(false);
        closeBanner();
      });
    }

    var saveButton = banner.querySelector('[data-cookie-save]');
    if (saveButton) {
      saveButton.addEventListener('click', function () {
        writeCookieConsent(analyticsToggle && analyticsToggle.checked);
        closeBanner();
      });
    }

    var reopenButtons = document.querySelectorAll('[data-cookie-reopen]');
    Array.prototype.forEach.call(reopenButtons, function (button) {
      button.addEventListener('click', function () {
        if (prefsPanel) prefsPanel.hidden = false;
        if (manageButton) manageButton.setAttribute('aria-expanded', 'true');
        banner.hidden = false;
        syncOffset();
        banner.setAttribute('tabindex', '-1');
        banner.focus();
      });
    });
  }

  /**
   * `data-confirm="…"` on a form asks before submitting (CSP is script-src
   * 'self', so an inline onsubmit cannot be used). Optional
   * `data-confirm-label="Cancel appointment"` names the confirming button.
   *
   * Uses a modal <dialog> (role=alertdialog, focus starts on the safe
   * "Keep" button, Escape cancels, focus returns to the button that was
   * pressed) and falls back to window.confirm where <dialog> is missing.
   * Registered before the submit guards; stopImmediatePropagation keeps a
   * cancelled submit from leaving its button stuck on "Working…".
   */
  function initConfirmForms() {
    var forms = document.querySelectorAll('form[data-confirm]');
    if (!forms.length) return;

    var supportsDialog = typeof window.HTMLDialogElement === 'function';
    var dialog = null;
    var pending = null;

    function buildDialog() {
      dialog = document.createElement('dialog');
      dialog.className = 'confirm-dialog';
      dialog.setAttribute('role', 'alertdialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'confirm-dialog-title');
      dialog.setAttribute('aria-describedby', 'confirm-dialog-message');
      dialog.innerHTML =
        '<h2 class="confirm-dialog__title" id="confirm-dialog-title">Are you sure?</h2>' +
        '<p class="confirm-dialog__message" id="confirm-dialog-message"></p>' +
        '<div class="confirm-dialog__actions">' +
        '<button type="button" class="button button--secondary" data-confirm-cancel>Keep it</button>' +
        '<button type="button" class="button button--danger" data-confirm-ok>Confirm</button>' +
        '</div>';
      document.body.appendChild(dialog);

      dialog.querySelector('[data-confirm-cancel]').addEventListener('click', function () {
        dialog.close('cancel');
      });
      dialog.querySelector('[data-confirm-ok]').addEventListener('click', function () {
        dialog.close('confirm');
      });
      dialog.addEventListener('close', function () {
        var current = pending;
        pending = null;
        if (!current) return;
        if (dialog.returnValue === 'confirm') {
          current.form.setAttribute('data-confirmed', '');
          if (typeof current.form.requestSubmit === 'function') {
            current.form.requestSubmit(current.submitter || undefined);
          } else {
            current.form.submit();
          }
        } else if (current.submitter) {
          current.submitter.focus();
        }
      });
    }

    forms.forEach(function (form) {
      form.addEventListener('submit', function (event) {
        if (form.hasAttribute('data-confirmed')) {
          form.removeAttribute('data-confirmed');
          return;
        }

        var message = form.getAttribute('data-confirm');
        event.preventDefault();
        event.stopImmediatePropagation();

        if (!supportsDialog) {
          if (window.confirm(message)) {
            form.setAttribute('data-confirmed', '');
            if (typeof form.requestSubmit === 'function') form.requestSubmit(event.submitter || undefined);
            else form.submit();
          }
          return;
        }

        if (!dialog) buildDialog();
        pending = { form: form, submitter: event.submitter || form.querySelector('[type="submit"]') };
        dialog.returnValue = '';
        dialog.querySelector('.confirm-dialog__message').textContent = message;
        dialog.querySelector('[data-confirm-ok]').textContent =
          form.getAttribute('data-confirm-label') || 'Confirm';
        dialog.showModal();
        dialog.querySelector('[data-confirm-cancel]').focus();
      });
    });
  }

  /** `data-auto-print` opens the browser print dialog once the page has loaded (printable receipts). */
  function initAutoPrint() {
    if (!document.querySelector('[data-auto-print]')) return;
    if (document.readyState === 'complete') window.print();
    else window.addEventListener('load', function () { window.print(); });
  }

  function init() {
    initPublicNav();
    initAppSidebar();
    initPortalUserMenu();
    initTableScroll();
    initReferralCopy();
    initClientValidation();
    initSlotPickers();
    initUploadLimits();
    initConfirmForms();
    initSubmitGuards();
    initAutoPrint();
    initFlashDismiss();
    initScrollReveal();
    initHeroVideo();
    initHeroJourney();
    initCookieBanner();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
