// Window Search Provider: show open windows as search results in the overview.
//
// https://gjs.guide/extensions/
// view log: journalctl /usr/bin/gnome-shell -f -o cat

import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const LOG_PREFIX = 'WINDOW SEARCH PROVIDER';

let debugEnabled = false;

function logDebug(...args) {
  if (debugEnabled)
    console.log(LOG_PREFIX, 'DEBUG', ...args);
}

function logInfo(...args) {
  console.log(LOG_PREFIX, 'INFO', ...args);
}

function logWarning(...args) {
  console.warn(LOG_PREFIX, 'WARNING', ...args);
}

function logError(...args) {
  console.error(LOG_PREFIX, 'ERROR', ...args);
}

const defaultPrefs = {
  // Show results under a "Windows" header with an icon (list layout).
  useAppInfo: true,

  // Optional search prefix(es) that are stripped from the first term, to
  // boost window results over application results.
  searchPrefix: 'w',

  debug: false,
};

function fuzzyMatch(term, text) {
  let pos = -1;
  const matches = [];
  const _text = text.toLowerCase();
  const _term = term.toLowerCase();

  for (const c of _term) {
    while (true) {
      pos += 1;
      if (pos >= _text.length)
        return false;
      if (_text[pos] === c) {
        matches.push(pos);
        break;
      }
    }
  }

  return matches;
}

function makeResult(window, id) {
  const app = Shell.WindowTracker.get_default().get_window_app(window);
  const appName = app ? app.get_name() : '';
  const windowTitle = window.get_title() ?? '';

  return {
    id,
    name: appName ? `${appName}: ${windowTitle}` : windowTitle,
    appName,
    windowTitle,
    window,
    app,
  };
}

function loadPrefs(extensionPath) {
  const candidates = [
    GLib.build_filenamev([GLib.get_user_config_dir(),
      'gnome-shell-window-search-provider', 'prefs.json']),
    GLib.build_filenamev([extensionPath, 'prefs.json']),
  ];

  for (const path of candidates) {
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
      continue;

    try {
      const [, bytes] = GLib.file_get_contents(path);
      const prefs = JSON.parse(new TextDecoder('utf-8').decode(bytes));
      logInfo(`Read prefs ${path}`);
      return {...defaultPrefs, ...prefs};
    } catch (e) {
      logError(`Error reading prefs file ${path}: ${e}`);
    }
  }

  return {...defaultPrefs};
}

class WindowSearchProvider {
  constructor(extension, prefs) {
    this.id = extension.uuid;
    this.prefs = prefs;
    this.isRemoteProvider = false;
    // Clicking the provider icon would try to launch appInfo as an app.
    this.canLaunchSearch = false;

    // With an appInfo the results are shown as a list with a header; without
    // one they are shown as an icon grid.
    // It must be a real Gio.AppInfo: the shell passes it to the parental
    // controls filter, which rejects plain JS objects.
    if (prefs.useAppInfo) {
      const keyFile = new GLib.KeyFile();
      const data = [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Windows',
        'Icon=focus-windows-symbolic',
        'Exec=true',
      ].join('\n');
      keyFile.load_from_data(data, data.length, GLib.KeyFileFlags.NONE);
      this.appInfo = GioUnix.DesktopAppInfo.new_from_keyfile(keyFile);
    } else {
      this.appInfo = null;
    }

    this.windows = {};
    this.resultIds = [];
    this.action = 'activate';
  }

  _collectWindows() {
    this.windows = {};
    global.display.get_tab_list(Meta.TabList.NORMAL, null).forEach((w, i) => {
      const id = `w${i}-${w.get_id()}`;
      this.windows[id] = makeResult(w, id);
    });
  }

  _stripPrefix(terms) {
    let prefixes = this.prefs.searchPrefix;
    if (!prefixes)
      return;
    if (!Array.isArray(prefixes))
      prefixes = [prefixes];

    for (const prefix of prefixes) {
      if (prefix && terms[0].startsWith(prefix)) {
        logDebug(`removing prefix ${prefix}`);
        terms[0] = terms[0].substring(prefix.length);
      }
    }
  }

  _getResultSet(terms) {
    let _terms = [...terms];
    let selection = null;
    let m;
    this.action = 'activate';

    this._stripPrefix(_terms);

    const last = () => _terms[_terms.length - 1];
    const replaceLast = rest => {
      if (rest !== '')
        _terms[_terms.length - 1] = rest;
      else
        _terms.pop();
    };

    if (_terms.length > 1 && _terms[0][0] === '!') {
      // action at the start: "!x foo"
      if (_terms[0].toLowerCase() === '!x')
        this.action = 'close';
      _terms = _terms.slice(1);
    } else if ((m = last().match(/(.*)[!/]x$/))) {
      // or at the end: "foo!x" / "foo/x"
      this.action = 'close';
      replaceLast(m[1]);
    } else if ((m = last().match(/(.*)[!/](\d+)$/))) {
      // "foo/2": select the 2nd match
      selection = parseInt(m[2]);
      replaceLast(m[1]);
    } else if ((m = last().match(/(.*)[!/]$/))) {
      replaceLast(m[1]);
    }

    let match;
    if (_terms.length > 0 && _terms[0][0] === '/') {
      let regex;
      try {
        regex = new RegExp(_terms.join('.*?').substring(1), 'i');
      } catch (e) {
        // incomplete regex while typing
        return [];
      }
      match = s => {
        const r = s.match(regex);
        return r ? r[0].length + 1 : false;
      };
    } else {
      const term = _terms.join('');
      match = s => {
        const r = fuzzyMatch(term, s);
        if (!r)
          return false;
        return r.length ? r[r.length - 1] - r[0] : 0;
      };
    }

    const results = [];
    for (const [id, candidate] of Object.entries(this.windows)) {
      const weight = match(candidate.name);
      if (weight !== false)
        results.push({weight, id});
    }
    results.sort((a, b) => a.weight - b.weight);

    this.resultIds = results.map(item => item.id);

    if (selection !== null) {
      if (selection < 1 || selection > results.length)
        return [];
      return [results[selection - 1].id];
    }

    logDebug(`resultSet: ${this.resultIds}`);
    return this.resultIds;
  }

  getInitialResultSet(terms, _cancellable) {
    logDebug(`getInitialResultSet: ${terms.join(' ')}`);
    this._collectWindows();
    return Promise.resolve(this._getResultSet(terms));
  }

  getSubsearchResultSet(_previousResults, terms, cancellable) {
    return this.getInitialResultSet(terms, cancellable);
  }

  getResultMetas(resultIds, _cancellable) {
    const metas = resultIds
      .filter(id => id in this.windows)
      .map(id => {
        const result = this.windows[id];
        return {
          id,
          name: result.windowTitle,
          description: result.appName,
          createIcon: size => result.app
            ? result.app.create_icon_texture(size)
            : new St.Icon({icon_name: 'application-x-executable', icon_size: size}),
        };
      });
    return Promise.resolve(metas);
  }

  filterResults(results, _maxResults) {
    return results;
  }

  activateResult(resultId, _terms) {
    logDebug(`activateResult ${resultId} action: ${this.action}`);
    if (this.action === 'close') {
      for (const id of this.resultIds) {
        try {
          this.windows[id].window.delete(global.get_current_time());
        } catch (e) {
          logWarning(`Cannot close window ${id}: ${e}`);
        }
      }
      Main.overview.hide();
      return;
    }

    const result = this.windows[resultId];
    if (result)
      Main.activateWindow(result.window);
  }

  launchSearch(_terms) {
  }
}

export default class WindowSearchProviderExtension extends Extension {
  enable() {
    const prefs = loadPrefs(this.path);
    debugEnabled = !!prefs.debug;

    this._provider = new WindowSearchProvider(this, prefs);
    Main.overview.searchController.addProvider(this._provider);
  }

  disable() {
    if (this._provider) {
      Main.overview.searchController.removeProvider(this._provider);
      this._provider = null;
    }
  }
}
