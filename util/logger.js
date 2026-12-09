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
  "private_key_passwd", "private_key2_passwd", "auth_server_shared_secret", "acct_server_shared_secret"
]);

const REDACTED = "*** redacted ***";
// bounds the walk on huge objects (every value visited counts); past it the argument is dropped rather than printed unredacted
const REDACT_NODE_BUDGET = 10000;
const TOO_LARGE = new Error("redact budget exceeded");

function redactCopy(obj) {
  if (Array.isArray(obj))
    return obj.slice();
  if (obj instanceof Error) {
    // keep it a real Error so inspect still prints the stack
    const err = new Error(obj.message);
    Object.defineProperty(err, "stack", { value: obj.stack, writable: true, configurable: true });
    return Object.assign(err, obj);
  }
  return Object.assign({}, obj);
}

function redactCount(state) {
  if (++state.nodes > REDACT_NODE_BUDGET)
    throw TOO_LARGE;
}

// everything under a redacted key, keeping its shape
function redactAll(v, state) {
  redactCount(state);
  if (v === null || typeof v !== "object" || ArrayBuffer.isView(v) || state.inProgress.has(v))
    return REDACTED;
  state.inProgress.add(v);
  const out = Array.isArray(v) ? v.map(e => redactAll(e, state)) : {};
  if (!Array.isArray(v))
    for (const key of Object.keys(v))
      out[key] = redactAll(v[key], state);
  state.inProgress.delete(v);
  return out;
}

// copy-on-write: only the path to a redacted key is copied, an object without secrets is returned as is
function redactWalk(obj, state) {
  if (obj === null || typeof obj !== "object" || ArrayBuffer.isView(obj))
    return obj;
  if (state.done.has(obj))
    return state.done.get(obj);
  // a cycle back into an object being walked: its original may hold secrets not yet masked
  if (state.inProgress.has(obj))
    return "[Circular]";
  redactCount(state);
  state.inProgress.add(obj);
  let copy = null;
  for (const key of Object.keys(obj)) {
    redactCount(state);
    const v = obj[key];
    // functions are left out, as before: inspect would print their own fields unchecked
    if (typeof v === "function") {
      if (!copy)
        copy = redactCopy(obj);
      delete copy[key];
      continue;
    }
    const nv = keysToRedact.has(key) ? redactAll(v, state) : redactWalk(v, state);
    if (nv !== v) {
      if (!copy)
        copy = redactCopy(obj);
      copy[key] = nv;
    }
  }
  state.inProgress.delete(obj);
  const result = copy || obj;
  state.done.set(obj, result);
  return result;
}

// masks every field named in keysToRedact at any depth, in plain objects, arrays, errors and class instances
function redactLog(obj) {
  try {
    return redactWalk(obj, { done: new Map(), inProgress: new Set(), nodes: 0 });
  } catch (err) {
    if (err === TOO_LARGE)
      return "*** too large to redact, not logged ***";
    throw err;
  }
}

// pass in function arguments object and returns string with whitespaces
function argumentsToString(v) {
  // convert arguments object to real array
  var args = Array.prototype.slice.call(v);
  for (var k in args) {
    if (typeof args[k] === "object") {
      try {
        args[k] = redactLog(args[k]);
        if (typeof args[k] === "object")
          args[k] = require('util').inspect(args[k], false, null, true);
      } catch (err) {
        // a throwing getter or a too deep object: the original must not reach the log
        args[k] = "*** failed to redact, not logged ***";
      }
    }
  }
  return args.join(" ");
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
