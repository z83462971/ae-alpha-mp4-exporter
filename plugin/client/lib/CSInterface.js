/**
 * Minimal, standards-compatible Adobe CEP CSInterface bridge.
 * Supports CEP 9 - 12 in After Effects and degrades safely outside CEP.
 */
(function (global) {
  'use strict';

  var SystemPath = {
    USER_DATA: 'userData',
    COMMON_FILES: 'commonFiles',
    MY_DOCUMENTS: 'myDocuments',
    APPLICATION: 'application',
    EXTENSION: 'extension',
    HOST_APPLICATION: 'hostApplication'
  };

  function CSEvent(type, scope, appId, extensionId) {
    this.type = type;
    this.scope = scope || 'APPLICATION';
    this.appId = appId || '';
    this.extensionId = extensionId || '';
    this.data = '';
  }

  function CSInterface() {}

  CSInterface.prototype.isCEP = function () {
    return typeof global.__adobe_cep__ !== 'undefined';
  };

  CSInterface.prototype.evalScript = function (script, callback) {
    if (!this.isCEP()) {
      if (typeof callback === 'function') {
        callback('EvalScript error.');
      }
      return;
    }
    var cb = typeof callback === 'function' ? callback : function () {};
    global.__adobe_cep__.evalScript(script, cb);
  };

  CSInterface.prototype.getSystemPath = function (pathType) {
    if (!this.isCEP()) return '';
    var path = decodeURI(global.__adobe_cep__.getSystemPath(pathType));
    var os = this.getOSInformation();
    if (os.indexOf('Windows') >= 0) {
      path = path.replace(/^file:\/\/\//, '');
    } else {
      path = path.replace(/^file:\/\//, '');
    }
    return path;
  };

  CSInterface.prototype.getOSInformation = function () {
    var ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
    if (ua.indexOf('Windows') >= 0) return 'Windows';
    if (ua.indexOf('Mac') >= 0) return 'Mac OS';
    return 'Unknown';
  };

  CSInterface.prototype.getHostEnvironment = function () {
    if (!this.isCEP()) return null;
    try {
      return JSON.parse(global.__adobe_cep__.getHostEnvironment());
    } catch (e) {
      return null;
    }
  };

  CSInterface.prototype.addEventListener = function (type, listener, obj) {
    if (!this.isCEP()) return;
    global.__adobe_cep__.addEventListener(type, listener, obj);
  };

  CSInterface.prototype.removeEventListener = function (type, listener, obj) {
    if (!this.isCEP()) return;
    global.__adobe_cep__.removeEventListener(type, listener, obj);
  };

  CSInterface.prototype.dispatchEvent = function (event) {
    if (!this.isCEP()) return;
    if (typeof event.data === 'object') {
      event.data = JSON.stringify(event.data);
    }
    global.__adobe_cep__.dispatchEvent(event);
  };

  CSInterface.prototype.openURLInDefaultBrowser = function (url) {
    if (typeof global.cep !== 'undefined' && global.cep.util && global.cep.util.openURLInDefaultBrowser) {
      return global.cep.util.openURLInDefaultBrowser(url);
    }
    return null;
  };

  global.SystemPath = SystemPath;
  global.CSEvent = CSEvent;
  global.CSInterface = CSInterface;
})(typeof window !== 'undefined' ? window : globalThis);
