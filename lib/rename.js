// Naming rules shared by the server (real output names) and the browser (live preview).
// Plain script on purpose: loaded with require() in Node and with a <script> tag in the page.
(function (root) {
  'use strict';

  var TOKENS = ['name', 'n', 'w', 'h', 'date', 'time', 'format'];
  var ILLEGAL = /[\\/:*?"<>|\u0000-\u001f\u007f]/g;
  var RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i; // Windows device names

  function pad(value, width) {
    var s = String(value);
    while (s.length < width) s = '0' + s;
    return s;
  }

  function stripExtension(filename) {
    var i = filename.lastIndexOf('.');
    return i > 0 ? filename.slice(0, i) : filename;
  }

  function dateParts(d) {
    return {
      date: d.getFullYear() + '-' + pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2),
      time: pad(d.getHours(), 2) + pad(d.getMinutes(), 2) + pad(d.getSeconds(), 2),
    };
  }

  // ctx: { originalName, index (0-based position in the batch), width, height, ext, now }
  function render(rule, ctx) {
    var parts = dateParts(ctx.now || new Date());
    var counter = (rule.start || 0) + (ctx.index || 0);
    var out = String(rule.pattern || '{name}').replace(/\{([a-z]+)(?::(\d{1,2}))?\}/gi, function (all, key, width) {
      key = key.toLowerCase();
      switch (key) {
        case 'name': return stripExtension(ctx.originalName || 'image');
        case 'n': return pad(counter, width ? Number(width) : (rule.padding || 1));
        case 'w': return ctx.width != null ? String(ctx.width) : 'W';
        case 'h': return ctx.height != null ? String(ctx.height) : 'H';
        case 'date': return parts.date;
        case 'time': return parts.time;
        case 'format': return ctx.ext || '';
        default: return all; // unknown tokens are left as typed
      }
    });

    out = out.replace(ILLEGAL, '').replace(/\s+/g, ' ').trim();
    if (rule.spaces === '-' || rule.spaces === '_') out = out.replace(/ /g, rule.spaces);
    if (rule.case === 'lower') out = out.toLowerCase();
    else if (rule.case === 'upper') out = out.toUpperCase();
    return sanitize(out);
  }

  function sanitize(name) {
    var s = String(name).replace(ILLEGAL, '').replace(/\s+/g, ' ').trim();
    s = s.replace(/^\.+/, '').replace(/[. ]+$/, ''); // no leading dots, no trailing dots/spaces
    if (s.length > 180) s = s.slice(0, 180).trim();
    if (!s || RESERVED.test(s)) s = (s ? s + '_' : 'image');
    return s;
  }

  function unknownTokens(pattern) {
    var found = [];
    String(pattern || '').replace(/\{([a-z]+)(?::\d{1,2})?\}/gi, function (all, key) {
      if (TOKENS.indexOf(key.toLowerCase()) === -1 && found.indexOf(all) === -1) found.push(all);
      return all;
    });
    return found;
  }

  // Keeps names unique inside one output folder. Comparison ignores case because
  // macOS and Windows file systems do.
  function createNameRegistry() {
    var used = Object.create(null);
    return {
      reserve: function (base, ext) {
        var candidate = base + ext;
        var i = 2;
        while (used[candidate.toLowerCase()]) {
          candidate = base + '-' + i + ext;
          i += 1;
        }
        used[candidate.toLowerCase()] = true;
        return candidate;
      },
      release: function (filename) {
        delete used[String(filename).toLowerCase()];
      },
    };
  }

  var api = {
    TOKENS: TOKENS,
    render: render,
    sanitize: sanitize,
    unknownTokens: unknownTokens,
    createNameRegistry: createNameRegistry,
    stripExtension: stripExtension,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RenameRules = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
