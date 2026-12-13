/* TcgCos 插件 JS 桥 — 与 14-cos-transport.js 约定同名方法，均 Promise/回调风格 */
(function () {
  'use strict';
  var PLUGIN = 'TcgCos';

  function call(method, args, success, error, progress) {
    if (progress) {
      cordova.exec(
        function (r) { success && success(r); },
        function (e) { error && error(e); },
        PLUGIN, method, [args],
        { onProgress: function (p) { progress(p); } }
      );
    } else {
      cordova.exec(success || function () {}, error || function () {}, PLUGIN, method, [args]);
    }
  }

  module.exports = {
    upload: function (payload, ok, err, onProgress) { call('upload', payload, ok, err, onProgress); },
    head: function (payload, ok, err) { call('head', payload, ok, err); },
    remove: function (payload, ok, err) { call('remove', payload, ok, err); },
    signGetUrl: function (payload, ok, err) { call('signGetUrl', payload, ok, err); },
    abort: function (payload, ok, err) { call('abort', payload, ok, err); },
  };
})();
