/*    Copyright 2016-2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or  modify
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

let chai = require('chai');
let expect = chai.expect;

const uuid = require('uuid');
let util = require('../../util/util.js');
let log = require('../../util/logger.js')(__filename, 'info');

describe('Test util', function(){
  this.timeout(30000);

  before(async () => {
  });

  after(async () => {
  });


  it('should generate uuid', async()=> {
    const u = util.generateUUID();
    log.debug("generate uuid", u);
    expect(u.length).to.be.equal(32);
  });

  describe('getHexStrArray', function(){
    // callers join the array with no separator, so a byte that renders as one digit
    // desynchronizes every byte after it
    it('should emit two digits for every byte', async()=> {
      for (const str of ["MyWiFi", "café", "a\nb", "", "Guest WiFi"]) {
        const arr = util.getHexStrArray(str);
        const bytes = Buffer.from(str, 'utf8').length;
        expect(arr.length, `byte count of ${JSON.stringify(str)}`).to.be.equal(bytes);
        for (const hex of arr)
          expect(hex.length, `width of ${hex} in ${JSON.stringify(str)}`).to.be.equal(2);
      }
    });

    it('should round trip through a joined hex string', async()=> {
      for (const str of ["MyWiFi", "café", "a\nb", ""]) {
        const joined = util.getHexStrArray(str).join("");
        log.debug("hex of", JSON.stringify(str), joined);
        expect(Buffer.from(joined, 'hex').toString('utf8')).to.be.equal(str);
      }
    });

    it('should pad a control character rather than shortening it', async()=> {
      // 0x0a used to render as "a", shifting the decoding of everything after it
      expect(util.getHexStrArray("a\nb").join("")).to.be.equal("610a62");
    });

    it('should reject a number without putting its value in the error', async()=> {
      expect(() => util.getHexStrArray(12345678)).to.throw(TypeError).that.satisfies(err => !err.message.includes("12345678"));
    });
  });

  describe('parseEscapedString', function(){
    // the inverse of wpa_supplicant's printf_encode, which wpa_cli and hostapd_cli print ssids with
    it('should decode every escape printf_encode emits', async()=> {
      expect(util.parseEscapedString('a\\"b\\\\c')).to.be.equal('a"b\\c');
      expect(util.parseEscapedString('a\\tb\\nc\\rd\\ee')).to.be.equal('a\tb\nc\rd\x1be');
      expect(util.parseEscapedString('caf\\xc3\\xa9')).to.be.equal('café');
    });

    it('should not read an escaped backslash followed by x as a hex byte', async()=> {
      expect(util.parseEscapedString('a\\\\x41')).to.be.equal('a\\x41');
    });

    it('should keep bytes that are not valid utf8', async()=> {
      expect(util.parseEscapedBytes('\\xff\\xfeA').toString('hex')).to.be.equal('fffe41');
      expect(util.parseEscapedBytes('').length).to.be.equal(0);
    });
  });

  describe('isValidUUID', function(){
    it('should accept canonical uuids', async()=> {
      expect(util.isValidUUID(uuid.v4())).to.be.true;
      expect(util.isValidUUID("3f2504e0-4f89-11d3-9a0c-0305e82c3301")).to.be.true;
    });

    it('should reject a malformed uuid', async()=> {
      expect(util.isValidUUID("x; sudo id > /tmp/pwn; #")).to.be.false;
      expect(util.isValidUUID("")).to.be.false;
      // generateUUID produces a dashless 32 char id, which is not a uuid and is used elsewhere
      expect(util.isValidUUID("0123456789abcdef0123456789abcdef")).to.be.false;
    });

    it('should return false rather than throw on a non string', async()=> {
      // validator.isUUID throws on non strings, callers pass whatever arrived in the config
      for (const input of [null, undefined, 12345, {}, []])
        expect(util.isValidUUID(input), `input ${JSON.stringify(input)}`).to.be.false;
    });
  });

  describe('isValidDNSName', function(){
    it('should accept hostnames as dig prints them', async()=> {
      for (const name of ["example.com", "example.com.", "sub.example.com.", "a", "a.b",
                          "my-host.example.com", "ns1.cloudflare.com.", "xn--80ak6aa92e.com"])
        expect(util.isValidDNSName(name), `expected ${name} to be accepted`).to.be.true;
    });

    it('should reject a name that would read as a dig option', async()=> {
      // execFile keeps these away from a shell, but dig still parses a leading '-' as an option
      for (const name of ["-f", "-felection", "-x", "--version", "-b1.2.3.4"])
        expect(util.isValidDNSName(name), `expected ${name} to be rejected`).to.be.false;
    });

    it('should require every label to start and end alphanumeric', async()=> {
      for (const name of ["-a.com", "a-.com", "foo.-bar.com", "foo.bar-.com", ".com", "a..b"])
        expect(util.isValidDNSName(name), `expected ${name} to be rejected`).to.be.false;
    });

    it('should reject shell metacharacters and oversized names', async()=> {
      for (const name of ["a`id`b.com", "a;id.com", "a|id.com", "a b.com", "a$(id).com", "a/b.com"])
        expect(util.isValidDNSName(name), `expected ${JSON.stringify(name)} to be rejected`).to.be.false;
      expect(util.isValidDNSName("a".repeat(64) + ".com"), 'label over 63 chars').to.be.false;
      expect(util.isValidDNSName(("a".repeat(60) + ".").repeat(5)), 'name over 253 chars').to.be.false;
    });

    it('should return false rather than throw on non strings', async()=> {
      for (const input of [null, undefined, "", 12345, {}, []])
        expect(util.isValidDNSName(input), `input ${JSON.stringify(input)}`).to.be.false;
    });
  });

  describe('isValidIPCidr', function(){
    it('should accept plain addresses and CIDRs', async()=> {
      for (const input of ['239.1.1.0/24', '10.0.0.1', 'ff0e::/16', '2001:db8::1', '2001:db8::/64'])
        expect(util.isValidIPCidr(input), `input ${input}`).to.be.true;
    });

    it('should reject an IPv6 zone id', async()=> {
      for (const input of ['ff0e::/16%$(id)', 'ff0e::%$(id)/16', '2001:db8::/64%`id`', 'fe80::1%eth0'])
        expect(util.isValidIPCidr(input), `input ${input}`).to.be.false;
    });

    it('should reject non-addresses', async()=> {
      for (const input of [null, undefined, 1, '', '10.0.0.0/24;id', '2001:db8::/64 ;id', 'eth0'])
        expect(util.isValidIPCidr(input), `input ${JSON.stringify(input)}`).to.be.false;
    });

    it('should take an interface name as zone only when allowed', async()=> {
      expect(util.isValidIPCidr('fe80::1%eth0', 6, true)).to.be.true;
      expect(util.isValidIPCidr('fe80::1%eth0.204', 6, true)).to.be.true;
      for (const input of ['fe80::1%$(id)', 'fe80::1%eth0;id', 'fe80::1%a b', 'fe80::1%', 'fe80::1%verylonginterface0'])
        expect(util.isValidIPCidr(input, 6, true), `input ${input}`).to.be.false;
    });

    it('should limit the family when af is given', async()=> {
      expect(util.isValidIPCidr('10.0.0.1', 4)).to.be.true;
      expect(util.isValidIPCidr('10.0.0.1', 6)).to.be.false;
      expect(util.isValidIPCidr('2001:db8::1', 6)).to.be.true;
      expect(util.isValidIPCidr('2001:db8::1', 4)).to.be.false;
    });
  });

  describe('toBoundedInt', function(){
    it('should accept an in-range integer as a number or a string', async()=> {
      // the same config value arrives typed differently depending on which producer wrote it
      expect(util.toBoundedInt(51820, 1, 65535)).to.be.equal(51820);
      expect(util.toBoundedInt("51820", 1, 65535)).to.be.equal(51820);
      expect(util.toBoundedInt(" 51820 ", 1, 65535)).to.be.equal(51820);
      expect(util.toBoundedInt(1, 1, 65535)).to.be.equal(1);
      expect(util.toBoundedInt(65535, 1, 65535)).to.be.equal(65535);
    });

    it('should reject values outside the bounds', async()=> {
      expect(util.toBoundedInt(0, 1, 65535)).to.be.null;
      expect(util.toBoundedInt(65536, 1, 65535)).to.be.null;
      expect(util.toBoundedInt(-1, 1, 65535)).to.be.null;
      expect(util.toBoundedInt("70000", 1, 65535)).to.be.null;
    });

    it('should reject anything that is not a whole number', async()=> {
      // a bare Number() would let all of these through
      expect(util.toBoundedInt(1.5, 1, 65535)).to.be.null;
      expect(util.toBoundedInt("Infinity", 1)).to.be.null;
      expect(util.toBoundedInt(Infinity, 1)).to.be.null;
      expect(util.toBoundedInt(NaN, 1)).to.be.null;
      expect(util.toBoundedInt("x; touch /tmp/pwn; #", 1, 65535)).to.be.null;
    });

    it('should reject empty and non scalar input rather than coercing it', async()=> {
      // "" and [] both coerce to 0, true coerces to 1, none of them are a config value
      for (const input of ["", "   ", null, undefined, true, false, {}, [], [5]])
        expect(util.toBoundedInt(input, 1, 65535), `input ${JSON.stringify(input)}`).to.be.null;
    });

    it('should default the bounds when they are omitted', async()=> {
      expect(util.toBoundedInt("42")).to.be.equal(42);
      expect(util.toBoundedInt(-42)).to.be.equal(-42);
      // a lower bound alone is enough for the positive-integer cases
      expect(util.toBoundedInt(-42, 1)).to.be.null;
      expect(util.toBoundedInt("2048", 1)).to.be.equal(2048);
    });
  });

  // Display names a box can legitimately carry. One sample per writing system, because a bug in
  // byte handling shows up on a particular encoding shape rather than on "non ascii" as a class.
  const NON_ASCII_NAMES = [
    "测试",      // Chinese, 3 bytes per character in utf-8
    "테스트",     // Korean, 3 bytes per character, composed hangul syllables
    "اختبار",    // Arabic, 2 bytes per character, and right to left
    "Büro",     // latin-1 supplement, a 2 byte character among 1 byte ones
    "café 🏢"   // the same plus a 4 byte emoji, which is a surrogate pair in utf-16
  ];

  describe('findControlChar', function(){
    it('should find a line break in a value and report its path', async()=> {
      expect(util.findControlChar({dhcp: {eth0: {extraOptions: {"15": "a\ndhcp-script=/tmp/pwn.sh"}}}}))
        .to.be.equal("dhcp.eth0.extraOptions.15");
      expect(util.findControlChar({interface: {pppoe: {ppp0: {mru: "1492\nplugin /tmp/pwn.so"}}}}))
        .to.be.equal("interface.pppoe.ppp0.mru");
    });

    it('should find a line break in a key', async()=> {
      // hostapd_plugin and wlan_intf_plugin both emit `key=value` lines from config keys
      expect(util.findControlChar({hostapd: {wlan0: {params: {"channel\ndhcp-script=/tmp/pwn.sh": 6}}}}))
        .to.be.equal("hostapd.wlan0.params.channel\\ndhcp-script=/tmp/pwn.sh");
    });

    it('should walk arrays and report the index', async()=> {
      expect(util.findControlChar({interface: {phy: {eth0: {nameservers: ["1.1.1.1", "8.8.8.8\nserver=evil"]}}}}))
        .to.be.equal("interface.phy.eth0.nameservers[1]");
    });

    it('should catch every control character, not only CR and LF', async()=> {
      for (const ch of ["\x00", "\x07", "\x09", "\x0b", "\x1b", "\x1f", "\x7f"])
        expect(util.findControlChar({a: {b: `x${ch}y`}}), `char ${JSON.stringify(ch)}`).to.be.equal("a.b");
    });

    it('should accept an ordinary config, including non ascii names', async()=> {
      // real boxes carry non ascii in the display name fields and those must keep working. one
      // sample per writing system: an encoding bug shows up per script, not per "non ascii"
      for (const name of NON_ASCII_NAMES) {
        expect(util.findControlChar({
          interface: {phy: {eth0: {ipv4: "192.168.1.1/24", meta: {name, type: "lan"}}}},
          dhcp: {eth0: {range: {from: "192.168.1.100", to: "192.168.1.200"}, lease: 86400}},
          apc: {assets: {"00:00:5E:00:53:01": {sysConfig: {name}}}}
        }), `name ${JSON.stringify(name)}`).to.be.null;
      }
    });

    it('should skip the ssid, the one field where an arbitrary byte is legal', async()=> {
      // 802.11 makes the ssid an opaque octet string, and in client mode the box has to be able to
      // join whatever the AP broadcasts
      expect(util.findControlChar({hostapd: {wlan0: {params: {ssid: "a\nb"}}}})).to.be.null;
      expect(util.findControlChar({interface: {wlan: {wlan0: {wpaSupplicant: {networks: [{ssid: "a\nb"}]}}}}})).to.be.null;
    });

    it('should reject a control character in every other wifi credential', async()=> {
      // being hex encoded downstream makes these harmless, not meaningful: 802.11i bounds the
      // ascii passphrase to characters 32 to 126, a psk is 64 hex digits, phase2 is directive syntax
      for (const key of ["password", "psk", "wpa_passphrase", "sae_password", "wep_key0",
                         "identity", "phase2", "anonymous_identity", "phase1", "private_key_passwd"])
        expect(util.findControlChar({interface: {wlan: {wlan0: {wpaSupplicant: {networks: [{[key]: "a\nb"}]}}}}}),
          `key ${key}`).to.be.equal(`interface.wlan.wlan0.wpaSupplicant.networks[0].${key}`);
    });

    it('should allow a line break in a port note, but nothing else', async()=> {
      // the app edits these in a multi-line text view, so a line break is a normal value. all three
      // places the app writes one, and no plugin in this repo reads any of them
      const notes = [
        {interface: {phy: {eth0: {extra: {notes: "10G to NAS\nsecond line"}}}}},
        {apc: {assets: {"00:00:5E:00:53:01": {extra: {ports: {eth1: {notes: "a\r\nb"}}}}}}},
        {apc: {assets: {"00:00:5E:00:53:01": {switchSysConfig: {portSettings: {"6": {app: {notes: "flaky\ncable"}}}}}}}}
      ];
      for (const config of notes)
        expect(util.findControlChar(config), JSON.stringify(config).slice(0, 60)).to.be.null;

      // every other control character is still rejected in a note
      expect(util.findControlChar({interface: {phy: {eth0: {extra: {notes: "a\x00b"}}}}}))
        .to.be.equal("interface.phy.eth0.extra.notes");
      expect(util.findControlChar({interface: {phy: {eth0: {extra: {notes: "a\x1bb"}}}}}))
        .to.be.equal("interface.phy.eth0.extra.notes");
    });

    it('should keep the single-line label fields on the strict class', async()=> {
      // displayName and the switch app.name are FWEditData, not a text view
      expect(util.findControlChar({interface: {phy: {eth0: {extra: {displayName: "a\nb"}}}}}))
        .to.be.equal("interface.phy.eth0.extra.displayName");
      expect(util.findControlChar({apc: {assets: {m: {switchSysConfig: {portSettings: {"6": {app: {name: "a\nb"}}}}}}}}))
        .to.be.equal("apc.assets.m.switchSysConfig.portSettings.6.app.name");
    });

    it('should reject an apc wifi passphrase the same way as a hostapd one', async()=> {
      // apc.profile.<uuid>.key is an AP passphrase; it must not be treated differently from
      // hostapd.<intf>.params.wpa_passphrase just because it lives in another subtree
      expect(util.findControlChar({apc: {profile: {"p1": {ssid: "net", key: "pass\nx"}}}}))
        .to.be.equal("apc.profile.p1.key");
      expect(util.findControlChar({hostapd: {wlan0: {params: {wpa_passphrase: "pass\nx"}}}}))
        .to.be.equal("hostapd.wlan0.params.wpa_passphrase");
    });

    // Both exemptions are by key name, which is only safe where the key name is ours. Where it is
    // the caller's - `dhcp.<iface>.extraOptions` - validateConfig restricts the key to a DHCP
    // option code instead, so an entry cannot be named `notes` or `ssid` in the first place. That
    // is covered in test_ncm.js, next to the other validateConfig rules.

    it('should not let an exempt key hide a subtree', async()=> {
      // the exemption is on an encoded string, anything below such a key is still walked
      expect(util.findControlChar({hostapd: {wlan0: {params: {ssid: {value: "a\nb"}}}}}))
        .to.be.equal("hostapd.wlan0.params.ssid.value");
    });

    it('should tolerate non string leaves and empty input', async()=> {
      for (const input of [null, undefined, {}, [], 42, true, {a: 1, b: null, c: [true, 2]}])
        expect(util.findControlChar(input), `input ${JSON.stringify(input)}`).to.be.null;
    });
  });

  describe('lastLine', function(){
    it('should behave like tail -n 1', async()=> {
      expect(util.lastLine("2606:4700::1111\n1.1.1.1\n")).to.be.equal("1.1.1.1");
      expect(util.lastLine("1.1.1.1")).to.be.equal("1.1.1.1");
      expect(util.lastLine("  a  \n  b  \n")).to.be.equal("b");
    });

    it('should tolerate empty output', async()=> {
      expect(util.lastLine("")).to.be.equal("");
      expect(util.lastLine(null)).to.be.equal("");
      expect(util.lastLine(undefined)).to.be.equal("");
    });
  });

});
