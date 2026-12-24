/*    Copyright 2019 Firewalla Inc
 *
 *    This program is free software: you can redistribute it and/or modify
 *    it under the terms of the GNU Affero General Public License, version 3,
 *    as published by the Free Software Foundation.
 *
 *    This program is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Affero General Public License for more details.
 *
 *    You should have received a copy of the GNU Affero General Public License
 *    along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

'use strict'

const winston = require('winston');
const config = winston.config;

const loggerManager = require('./log_mgr.js');
const path = require('path');
const fs = require('fs');
const _ = require('lodash');

const moment = require('moment')
const LRU = require('lru-cache');

const rateLimitCache = new LRU({
  max: 1000,
  ttl: 1000 * 60 * 5
});

String.prototype.capitalizeFirstLetter = function () {
  return this.charAt(0).toUpperCase() + this.slice(1);
};

var production = false;

var globalLogLevel = 'info';

if (process.env.FWDEBUG) {
  globalLogLevel = process.env.FWDEBUG;
  console.log("LOGGER SET TO", globalLogLevel);
} else if (fs.existsSync("/home/pi/.firewalla/config/FWDEBUG")) {
  globalLogLevel = fs.readFileSync("/home/pi/.firewalla/config/FWDEBUG", "utf8").trim();
  console.log("LOGGER SET TO", globalLogLevel);
}

// hostapd params and wpa_supplicant networks pass these through from the network config by name,
// usernames and identities are account names, often an email
const keysToRedact = new Set([
  "password", "passwd", "psk", "key", "psks", "privateKey", "presharedKey", "username", "identity", "anonymous_identity",
  "wpa_passphrase", "wpa_psk", "sae_password", "wep_key0", "wep_key1", "wep_key2", "wep_key3",
  "private_key_passwd", "private_key2_passwd", "auth_server_shared_secret", "acct_server_shared_secret",
  "r0kh", "r1kh", "radius_das_client",
  "ap_pin", "wps_nfc_dev_pw", "wps_nfc_dh_privkey", "multi_ap_backhaul_wpa_passphrase", "multi_ap_backhaul_wpa_psk",
  "dpp_netaccesskey", "mka_cak", "mka_ckn", "private_key_passwd2", "pac_opaque_encr_key",
  "auth_server_private_key_passwd", "acct_server_private_key_passwd", "radius_server_tls_private_key_passwd", "imsi_identity",
  // the key protecting SAE password identifiers, and the identifiers, which name an account and its rotating aliases
  "sae_pw_id_key", "sae_password_id", "alt_sae_password_ids",
  // its test: backend keeps the passwords inline
  "ext_password_backend",
  // EAP phase1 options carry a WPS PIN and key in any of the string forms wpa_supplicant decodes
  "phase1",
  // RADIUS attributes the box adds to requests, one may be a User-Name
  "radius_auth_req_attr", "radius_acct_req_attr",
  "pin", "pin2", "pcsc_pin", "psk_list", "machine_identity", "machine_password", "machine_private_key_passwd", "machine_pin"
]);

// PKCS#11 ids and the credential paths that may hold a PKCS#11 URI, which can carry the token PIN in any of the string forms
// wpa_supplicant decodes: key_id, key2_id, key_id2, cert_id, ca_cert_id, private_key, client_cert, ca_cert and the like, also for
// the machine credential
const PKCS11_ID_KEY = /^(machine_)?(ca_cert|cert|key)2?_id2?$|^(machine_)?(private_key|client_cert|ca_cert)2?$/;

// wpa_supplicant and hostapd ignore the spaces around a key, so a padded name is the same setting
function isSecretKey(key) {
  const name = _.isString(key) ? key.trim() : key;
  return keysToRedact.has(name) || PKCS11_ID_KEY.test(name);
}

// a string as wpa_supplicant's printf_decode reads a config setting: \\, \", \n, \r, \t, \e, \xHH and octal escapes. Not the
// scan output decoder in util.js: that one follows wpa_cli's output, without octal or \e, and keeps its UTF-8 conversion
function printfDecode(value) {
  return value.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (m, e) => {
    if (e[0] === "x")
      return String.fromCharCode(parseInt(e.substring(1), 16));
    if (/^[0-7]/.test(e))
      return String.fromCharCode(parseInt(e, 8));
    return {n: "\n", r: "\r", t: "\t", e: "\x1b"}[e] || e;
  });
}

// a PKCS#11 URI carrying its token PIN, also hex or printf encoded, as wpa_supplicant takes any string setting in those forms
function hasTokenPin(value) {
  if (/pin-value=/i.test(value) || /pin-value=/i.test(printfDecode(value)))
    return true;
  const hex = value.trim();
  return hex.length >= 20 && hex.length % 2 === 0 && /^[0-9a-f]+$/i.test(hex)
    && /pin-value=/i.test(Buffer.from(hex, "hex").toString("latin1"));
}

// a value carrying a PKCS#11 token PIN is masked whole, as libp11 takes spaces and the rest of the URI into the PIN
function maskSecretOptions(key, value) {
  return hasTokenPin(value) ? "*** redacted ***" : value;
}

function redactLog(obj, redactRequired = false, depth) {
  if (!obj)
    return obj;
  // past the limit nothing below is checked, so it must not be printed either
  if (depth > 5)
    return _.isArray(obj) ? "[Array]" : "[Object]";
  // obj should be either object or array
  const objCopy = _.isArray(obj) ? [] : Object.create(obj);
  try {
    for (const key of Object.keys(obj)) {
      if (_.isFunction(obj[key]))
        continue;
      if (_.isPlainObject(obj[key]) || _.isArray(obj[key]))
        objCopy[key] = redactLog(obj[key], redactRequired || isSecretKey(key), depth + 1);
      else {
        if (redactRequired || isSecretKey(key))
          objCopy[key] = "*** redacted ***";
        else if (_.isString(obj[key]))
          objCopy[key] = maskSecretOptions(key, obj[key]);
        else
          objCopy[key] = obj[key];
      }
    }
  } catch (err) {}
  return objCopy;
}

// pass in function arguments object and returns string with whitespaces
function argumentsToString(v) {
  // convert arguments object to real array
  var args = Array.prototype.slice.call(v);
  let depth = 0;
  for (var k in args) {
    if (typeof args[k] === "object") {
      // args[k] = JSON.stringify(args[k]);
      if (_.isFunction(args[k]))
        continue;
      if (_.isArray(args[k]) || _.isPlainObject(args[k]))
        args[k] = redactLog(args[k], false, depth + 1);
      args[k] = require('util').inspect(args[k], false, null, true);
    }
  }
  var str = args.join(" ");
  return str;
}


function getFileTransport() {
  let loglevel = 'debug';
  // if (production) {
  //   loglevel = 'warn';
  // }

  return new(winston.transports.File)({
    level: loglevel,
    name: 'log-file',
    filename: process.title + ".log",
    json: false,
    dirname: process.env.FIREROUTER_LOG_DIR || process.env.HOME + "/logs",
    maxsize: 1000000,
    maxFiles: 3,
    timestamp: function() {
      return moment().format('YYYY-MM-DD HH:mm:ss')
    },
    formatter: function(options) {
      // - Return string will be passed to logger.
      // - Optionally, use options.colorize(options.level, <string>) to
      //   colorize output based on the log level.
      return options.timestamp() + ' ' +
        options.level.toUpperCase() + ' ' +
        (options.message ? options.message : '') +
        (options.meta && Object.keys(options.meta).length ? '\n\t'+ JSON.stringify(options.meta) : '' );
    }
  })
}

function getConsoleTransport() {
  let loglevel = 'silly';
  // if (production) {
  //   loglevel = 'warn';
  // }

  return new(winston.transports.Console)({
    level: loglevel,
    timestamp: function() {
      return moment().format('YYYY-MM-DD HH:mm:ss')
    },
    formatter: function(options) {
      // - Return string will be passed to logger.
      // - Optionally, use options.colorize(options.level, <string>) to
      //   colorize output based on the log level.
      return options.timestamp() + ' ' +
        config.colorize(options.level, options.level.toUpperCase()) + ' ' +
        (options.message ? options.message : '') +
        (options.meta && Object.keys(options.meta).length ? '\n\t'+ JSON.stringify(options.meta) : '' );
    }
  })
}

function getTestTransport() {
  return new(winston.transports.File) ({
    level: 'silly',
    name: 'log-file-test',
    filename: "test.log",
    dirname: "/home/pi/.forever",
    maxsize: 100000,
    maxFiles: 1,
    json: false,
    timestamp: true,
    colorize: true
  });
}

let fileTransport = getFileTransport()

let consoleTransport = null
if( production == false ) {
  consoleTransport = getConsoleTransport()
}

let testTransport = null
if (process.env.NODE_ENV === 'test') {
  testTransport = getTestTransport()
}

function setupLogger(transports) {
  var logger = new (winston.Logger)({
    transports: transports
  });

  return logger
}

const logger = setupLogger([fileTransport, consoleTransport, testTransport].filter(x => x != null))
const loglevelInt = logger.levels[logger.level]

module.exports = function (component) {
  component = path.basename(component).split(".")[0].capitalizeFirstLetter();

  // wrapping the winston function to allow for multiple arguments
  var wrap = {};
  wrap.component = component;
  wrap.effectiveLogLevel = null;

  let getLogLevel = function() {
    if(wrap.effectiveLogLevel) {
      return wrap.effectiveLogLevel;
    } else {
      return globalLogLevel;
    }
  }

  wrap.info = function () {
    if (logger.levels[getLogLevel()] < logger.levels['info']) {
      return // do nothing
    }
    logger.log.apply(logger, ["info", component + ": " + argumentsToString(arguments)]);
  };

  wrap.forceInfo = function() {
    logger.log.apply(logger, ["info", component + ": " + argumentsToString(arguments)]);
  }

  wrap.error = function () {
    if (logger.levels[getLogLevel()] < logger.levels['error']) {
      return // do nothing
    }
    logger.log.apply(logger, ["error", component + ": " + argumentsToString(arguments)]);
  };

  wrap.errorRateLimited = function (cooldownMs = 1000 * 60 * 5) {
    if (logger.levels[getLogLevel()] < logger.levels['error']) {
      return // do nothing
    }
    const args = Array.prototype.slice.call(arguments, 1);
    const argsString = argumentsToString(args);
    const key = "error:" + component + ": " + argsString;
    if (rateLimitCache.peek(key)) {
      return // rate limited
    }
    rateLimitCache.set(key, true, cooldownMs);
    logger.log.apply(logger, ["error", component + ": " + argsString]);
  };

  wrap.warn = function () {
    if (logger.levels[getLogLevel()] < logger.levels['warn']) {
      return // do nothing
    }
    logger.log.apply(logger, ["warn", component + ": " + argumentsToString(arguments)]);
  };

  wrap.verbose = function () {
    if (logger.levels[getLogLevel()] < logger.levels['verbose']) {
      return // do nothing
    }
    logger.log.apply(logger, ["verbose", component + ": " + argumentsToString(arguments)]);
  };

  wrap.debug = function () {
    if (logger.levels[getLogLevel()] < logger.levels['debug']) {
      return // do nothing
    }
    logger.log.apply(logger, ["debug", component + ": " + argumentsToString(arguments)]);
  };

  wrap.silly = function () {
    if (logger.levels[getLogLevel()] < logger.levels['silly']) {
      return // do nothing
    }
    logger.log.apply(logger, ["silly", component + ": " + argumentsToString(arguments)]);
  };

  wrap.setGlobalLogLevel = (level) => {
    globalLogLevel = level;
  };

  loggerManager.registerLogger(component, wrap);

  return wrap;
};

module.exports.argumentsToString = argumentsToString;
module.exports.isSecretKey = isSecretKey;
module.exports.maskSecretOptions = maskSecretOptions;
