/*    Copyright 2019-2026 Firewalla Inc.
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

'use strict';

const Promise = require('bluebird');
const { exec } = require('child-process-promise');
const log = require('../util/logger.js')('util');
const uuid = require('uuid');
const validator = require('validator');
const crypto = require('crypto');
const { Address4, Address6 } = require('ip-address');

const _ = require('lodash')

function extend(target) {
  var sources = [].slice.call(arguments, 1);
  sources.forEach(function (source) {
    for (var prop in source) {
      target[prop] = source[prop];
    }
  });
  return target;
}

function delay(t) {
  return new Promise(function (resolve) {
    setTimeout(resolve, t);
  });
}

// linux caps interface names at IFNAMSIZ-1 and forbids '/' and whitespace, this is that set
// minus every shell metacharacter
const INTF_NAME_REGEX = /^[A-Za-z0-9._:@-]{1,15}$/;
// a string only: test() would coerce a non-string such as ['eth0'] or 1 and accept it
const isValidIntfName = (v) => _.isString(v) && INTF_NAME_REGEX.test(v);

// an address or CIDR safe to put on a command line. ip-address takes anything after '%' as an IPv6 zone id
// (e.g. "ff0e::/16%$(id)"), so a zone is rejected, or with allowIntfZone held to an interface name as in
// a link-local DNS server "fe80::1%eth0". af limits the family to 4 or 6
function isValidIPCidr(value, af, allowIntfZone = false) {
  if (!_.isString(value))
    return false;
  if (af !== 6 && new Address4(value).isValid())
    return true;
  if (af === 4)
    return false;
  const addr6 = new Address6(value);
  if (!addr6.isValid())
    return false;
  return !addr6.zone || allowIntfZone && isValidIntfName(addr6.zone.slice(1));
}

function wrapIptables(rule) {
  const res = rule.match(/ -[AID] /);

  if (!res) return rule;

  const command = res[0];
  const checkRule = rule.replace(command, " -C ");

  switch (command) {
    case " -I ":
    case " -A ":
      return `bash -c '${checkRule} &>/dev/null || ${rule}'`;

    case " -D ":
      return `bash -c '${checkRule} &>/dev/null && ${rule}; true'`;
  }
}

// wpa_cli exits 0 when wpa_supplicant replies FAIL, so the reply to a command expecting OK is checked
function expectWpaCliOK(result, args) {
  const reply = result.stdout.trim();
  if (reply !== "OK")
    throw new Error(reply || `no reply to ${args[0]}`);
}

// a failed wpa_cli run's message carries its command line, which can hold a psk or password
function wpaCliFailureMessage(err, what) {
  return err.code !== undefined ? `Failed to ${what}, wpa_cli exited with ${err.code}` : err.message;
}

async function generatePSK(ssid, passphrase) {
  const platform = require('../platform/PlatformLoader.js').getPlatform()
  const ssidHex = _getCLangHexString(ssid);
  const passphraseHex = _getCLangHexString(passphrase);
  const lines = await exec(`bash -c "${await platform.getWpaPassphraseBinPath()} ${ssidHex} ${passphraseHex}"`).then((result) => result.stdout.trim().split('\n').map(line => line.trim())).catch(err => []);
  for (const line of lines) {
    if (line.startsWith("psk="))
      return line.substring(4);
  }
  return null;
}

function _getCLangHexString(str) {
  const hexArray = getHexStrArray(str);
  return `$'${hexArray.map(hex => `\\x${hex}`).join("")}'`;
}

function getHexStrArray(str) {
  if (typeof str !== 'string')
    throw new TypeError(`Expected a string, got ${typeof str}`);
  const result = [];
  const buf = Buffer.from(str, 'utf8');
  for (let i = 0; i < buf.length; i++) {
    // pad to 2 digits, callers that join without a separator rely on a fixed width per byte
    result.push(Number(buf[i]).toString(16).padStart(2, '0'));
  }
  return result;
}

async function generateWpaSupplicantConfig(key, values) {
  const storage = require('./storage.js');
  let value = values[key];
  switch (key) {
    case "ssid":
    case "password":
    case "wep_key0":
    case "wep_key1":
    case "wep_key2":
    case "wep_key3":
    case "identity":
    case "phase2":
    case "sae_password":
      // use hex string for ssid/eap password in case of special characters
      value = getHexStrArray(value).join("");
      break;
    case "psk":
      value = await generatePSK(values["ssid"], value);
      break;
    case "ca_cert":
    case "ca_cert2":
    case "client_cert":
    case "client_cert2":
    case "private_key":
    case "private_key2":
      value = `"${storage.getSavedFilePath(value)}"`;
      break;
    case "anonymous_identity":
    case "phase1":
    case "private_key_passwd":
    case "private_key2_passwd":
      value = `"${value}"`;
      break
    default:
      if (Array.isArray(value))
        value = value.join(' ')
  }
  return value;
}

function parseEscapedString(escaped) {
  if (!escaped) return ''
  if (!_.isString(escaped)) throw new Error('Invalid Input', escaped)

  const chArray = []
  let i = 0
  while (i < escaped.length) {
    if (escaped[i] === '\\') {
      i ++
      switch(escaped[i]) {
        case 't':
          i ++
          chArray.push('\t')
          continue
        case 'v':
          i ++
          chArray.push('\v')
          continue
        case 'x':
          i ++
          const num = parseInt(escaped[i++] + escaped[i++], 16)
          chArray.push(String.fromCharCode(num))
          continue
      }
    }
    // \' \" \\ are pushed here
    chArray.push(escaped[i++])
  }
  return Buffer.from(chArray.join(''), 'latin1').toString()
}

function parseHexString(str) {
  if (!str) return ''
  if (!_.isString(str)) throw new Error('Invalid Input', str)

  const chArray = []
  let i = 0
  while (i < str.length) {
    const num = parseInt(str[i++] + str[i++], 16)
    chArray.push(String.fromCharCode(num))
  }
  return Buffer.from(chArray.join(''), 'latin1').toString()
}

// js equivalent of piping command output through `tail -n 1`
function lastLine(stdout) {
  const lines = (stdout || "").trim().split('\n');
  return lines[lines.length - 1].trim();
}

function freqToChannel(freq) {
  if (freq >= 2412 && freq <= 2472) return Math.round((freq - 2407) / 5)
  else if (freq == 2484) return 14
  else if (freq > 5000 && freq < 6000) return Math.round((freq - 5000) / 5)
  else {
    log.error('Unknown frequency', JSON.stringify(freq))
    return null
  }
}

function channelToFreq(channel) {
  if (channel >= 1 && channel < 14) return channel * 5 + 2407
  else if (channel == 14) return 2484
  // assume these are 5G channels, channels under 30 are ignored
  else if (channel >= 30 && channel < 200) return channel * 5 + 5000
  else {
    log.error('Unknown channel', JSON.stringify(channel))
    return null
  }
}

function parseNumList(str) {
  const result = []
  for (const item of str.split(',')) {
    const bounds = item.split('-')
    if (bounds.length == 1)
      result.push(Number(bounds[0]))
    else {
      const lower = Number(bounds[0])
      const upper = Number(bounds[1])
      if (upper < lower) continue

      for (let num = lower; num <= upper; num++)
        result.push(num)
    }
  }

  return result.filter(n => !isNaN(n))
}

function generateUUID() {
  const ts = Date.now() + '';
  return uuid.v4().replace(/-/g,"").substring(ts.length) + ts;
}

/**
 * Generate a random MAC address with a three-byte prefix
 * @param {string} prefix - Three-byte MAC prefix (e.g., "00:11:22")
 * @returns {string} Random MAC address with the specified prefix
 */
function generateRandomMacAddress(prefix = "20:6D:31") {
  // Validate prefix format (should be 3 bytes in XX:XX:XX format)
  const prefixPattern = /^([0-9A-Fa-f]{2}):([0-9A-Fa-f]{2}):([0-9A-Fa-f]{2})$/;
  if (!prefixPattern.test(prefix)) {
    throw new Error('Invalid MAC prefix format. Expected format: XX:XX:XX');
  }

  // Generate 3 random bytes for the remaining part
  const randomBytes = [];
  for (let i = 0; i < 3; i++) {
    randomBytes.push(Math.floor(Math.random() * 256).toString(16).padStart(2, '0'));
  }

  // Combine prefix with random bytes
  const randomMac = `${prefix}:${randomBytes.join(':')}`;
  return randomMac.toUpperCase();
}

function isValidMacAddress(mac) {
  if (!mac || !_.isString(mac)) return false;
  return /^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(mac);
}

function generateDeterministicMacAddress(seed, prefix = "20:6D:31") {
  const prefixPattern = /^([0-9A-Fa-f]{2}):([0-9A-Fa-f]{2}):([0-9A-Fa-f]{2})$/;
  if (!prefixPattern.test(prefix)) {
    throw new Error('Invalid MAC prefix format. Expected format: XX:XX:XX');
  }

  const hash = crypto.createHash('sha256').update(String(seed)).digest();
  const suffix = Array.from(hash.subarray(0, 3)).map(b => b.toString(16).padStart(2, '0'));

  return `${prefix}:${suffix.join(':')}`.toUpperCase();
}

// a caller supplied uuid is used verbatim in shell commands and config file paths, so callers
// need to reject a malformed one. validator throws on non-strings, hence the guard
function isValidUUID(id) {
  if (!id || !_.isString(id)) return false;
  return validator.isUUID(id);
}

// A dns name, optionally fully qualified, as dig prints it.
//
// Every label has to start and end alphanumeric. That is the hostname rule, and it is also what
// keeps a leading '-' out: these names are passed to dig as operands, and while execFile keeps them
// away from a shell it does not stop dig itself reading a value like "-felection" as an option.
// Rejecting a name here degrades gracefully - the caller falls back to a non-authoritative lookup.
const DNS_LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?';
const DNS_NAME_REGEX = new RegExp(`^(?=.{1,253}\\.?$)${DNS_LABEL}(?:\\.${DNS_LABEL})*\\.?$`);

function isValidDNSName(name) {
  if (!name || !_.isString(name)) return false;
  return DNS_NAME_REGEX.test(name);
}

/**
 * Coerce a config supplied value to an integer inside [min, max], or null if it is not one.
 *
 * The same value can arrive as a number or as a string depending on which producer wrote the
 * config, and it usually ends up interpolated into a shell command, so a bare Number() is not
 * enough - it lets NaN, floats, negatives and Infinity through. Callers that need setup and
 * teardown to agree on a value should both go through this.
 *
 * @param {*} value - the raw config value
 * @param {number} [min] - lowest accepted value, inclusive
 * @param {number} [max] - highest accepted value, inclusive
 * @returns {number|null} the integer, or null when the value is unusable
 */
function toBoundedInt(value, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  // booleans and objects coerce to numbers in js, none of them are a config value we want
  if (!_.isNumber(value) && !_.isString(value)) return null;
  if (_.isString(value) && value.trim() === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

/**
 * A DHCPv6 DUID as dhcpcd stores it: colon-separated hex bytes, a known 2-byte type (1-4) and at
 * most 128 more bytes (RFC 8415). The value reaches a shell command, so nothing else passes.
 * @returns {string|null} the DUID lowercased, or null when it is not one
 */
function normalizeDuid(value) {
  if (!_.isString(value)) return null;
  const duid = value.trim().toLowerCase();
  return /^00:0[1-4](:[0-9a-f]{2}){1,128}$/.test(duid) ? duid : null;
}

// Matches if a value holds any control character. Config values reach line-oriented files that a
// root daemon reads (pppd options, dnsmasq conf, dhcpcd.conf, hostapd.conf, wpa_supplicant.conf)
// and command lines, where a line break stops being data and starts a directive or a command.
// Same character class as firewalla's Constants.REGEX_CONTROL_CHARS, so both repos reject the same
// thing. firewalla also has a MULTILINE variant for its free text `notes` field; there is no
// equivalent here - nothing in a network config is a text area.
const REGEX_CONTROL_CHARS = /[\x00-\x1f\x7f]/;

// The ssid is the one field where an arbitrary byte is legitimate input rather than a mistake.
// 802.11 defines it as an opaque octet string of 0 to 32 bytes, and in client mode the box does not
// choose it: to use someone else's wifi as a WAN it has to be configurable with whatever that AP
// broadcasts. Refusing one would make such a network impossible to join at all.
//
// This is about what is legal, not about what is safe. Every wifi credential is hex encoded before
// it is written - generateWpaSupplicantConfig above, and hostapd_plugin.js turning ssid into ssid2
// and wpa_passphrase into wpa_psk - but that encoding happens downstream, at write time, from the
// raw value the config carries. It makes a control character harmless; it does not make one
// meaningful. So the passphrases are NOT exempt: 802.11i defines the ASCII passphrase as characters
// 32 to 126, a psk is 64 hex digits, an EAP identity is a displayable string, and phase2 is
// directive syntax such as auth=MSCHAPV2. A control character in any of those is a paste accident.
const CONTROL_CHAR_EXEMPT_KEYS = new Set(["ssid"]);

// Same class but tolerating CR and LF, for free text the user types into a multi-line editor.
// Identical to firewalla's Constants.REGEX_CONTROL_CHARS_MULTILINE, which exists for the same
// reason on its side (the `notes` field of a policy rule).
const REGEX_CONTROL_CHARS_MULTILINE = /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/;

// `notes` is a port label the user types in the app, and its editor is a multi-line text view
// (`FWTextViewData`, height 175, "same height as the device note editor" in
// FWPortNameViewController.m), so a line break in one is a normal value, not an attack. The app
// validates length only, and its normalizer trims the ends, so an interior newline is preserved.
// It reaches three places in the config, all written by serializing the whole config and saving it:
//   interface.phy.<eth>.extra.notes                          (FWNetworkPhy.m)
//   apc.assets.<mac>.extra.ports.<eth>.notes                 (FWNetworkAsset.m)
//   apc.assets.<mac>.switchSysConfig.portSettings.<n>.app.notes  (FWSwitchPortSettings.m)
// No plugin in this repo reads any of them, so none is a sink here. The sibling `displayName` and
// `app.name` are single-line editors (`FWEditData`) and stay on the strict class.
const CONTROL_CHAR_MULTILINE_KEYS = new Set(["notes"]);

/**
 * Walk a parsed config and find the first string holding a control character.
 *
 * Object keys are checked as well as values: hostapd_plugin and wlan_intf_plugin both emit
 * `key=value` lines straight from config keys, so a line break in a key injects a directive the
 * same way a line break in a value does.
 *
 * @param {*} obj - parsed config, or any subtree of one
 * @param {string} [path] - path prefix, used to build the returned location
 * @returns {string|null} path of the offending string, or null when there is none. The path is
 *   safe to log: a key is escaped through JSON so a control character in one cannot break the
 *   log line. The offending *value* is never returned - it can be a passphrase or a private key.
 */
function findControlChar(obj, path = "") {
  if (_.isString(obj))
    return REGEX_CONTROL_CHARS.test(obj) ? (path || "config") : null;
  if (_.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const found = findControlChar(obj[i], `${path}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (_.isObject(obj)) {
    for (const key of Object.keys(obj)) {
      // JSON escaping turns a control character in the key into a printable two character form
      const keyPath = path ? `${path}.${JSON.stringify(key).slice(1, -1)}` : JSON.stringify(key).slice(1, -1);
      if (REGEX_CONTROL_CHARS.test(key))
        return keyPath;
      // both exemptions are on the value only, an object below such a key is still walked
      if (_.isString(obj[key])) {
        if (CONTROL_CHAR_EXEMPT_KEYS.has(key))
          continue;
        if (CONTROL_CHAR_MULTILINE_KEYS.has(key)) {
          if (REGEX_CONTROL_CHARS_MULTILINE.test(obj[key]))
            return keyPath;
          continue;
        }
      }
      const found = findControlChar(obj[key], keyPath);
      if (found) return found;
    }
  }
  return null;
}

// milliseconds on a monotonic clock, unlike Date.now() not moved by a clock correction
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

// the bridge an interface is a port of, from sysfs, or null
async function getBridgeMaster(intf) {
  return require('fs').promises.readlink(`/sys/class/net/${intf}/master`).then((p) => p.split('/').pop(), () => null);
}

// written to a temp file and renamed, so a reader never sees the file missing or half written. durable: on disk, the rename
// included, before it returns
async function writeFileAtomic(path, content, {mode, durable = false} = {}) {
  const fsp = require('fs').promises;
  const tmpPath = `${path}.tmp`;
  if (!durable) {
    await fsp.writeFile(tmpPath, content, mode !== undefined ? {mode} : undefined);
    await fsp.rename(tmpPath, path);
    return;
  }
  const fh = await fsp.open(tmpPath, "w", mode);
  try {
    await fh.writeFile(content);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmpPath, path);
  const dir = await fsp.open(path.substring(0, path.lastIndexOf("/")) || "/", "r");
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

module.exports = {
  expectWpaCliOK: expectWpaCliOK,
  wpaCliFailureMessage: wpaCliFailureMessage,
  writeFileAtomic: writeFileAtomic,
  getBridgeMaster: getBridgeMaster,
  monotonicMs: monotonicMs,
  extend: extend,
  delay: delay,
  wrapIptables: wrapIptables,
  isValidIPCidr,
  INTF_NAME_REGEX,
  isValidIntfName,
  getHexStrArray: getHexStrArray,
  generatePSK: generatePSK,
  generateWpaSupplicantConfig: generateWpaSupplicantConfig,
  generateUUID,
  generateRandomMacAddress,
  generateDeterministicMacAddress,
  isValidMacAddress,
  isValidUUID,
  isValidDNSName,
  toBoundedInt,
  normalizeDuid,
  REGEX_CONTROL_CHARS,
  REGEX_CONTROL_CHARS_MULTILINE,
  findControlChar,
  parseEscapedString,
  parseHexString,
  lastLine,
  freqToChannel,
  channelToFreq,
  parseNumList,
};
