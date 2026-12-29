/*    Copyright 2016-2024 Firewalla Inc.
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

const fs = require('fs');
const exec = require('child-process-promise').exec;

const os = require('os');
const path = require('path');

const r = require('../../util/firerouter');
let log = require('../../util/logger.js')(__filename, 'info');
const routing = require('../../util/routing.js');
const sysctl = require('../../util/sysctl.js');
const util = require('../../util/util.js');

// the last two describes drive applyIpv6Settings, which restarts dhcpcd6 on a real interface, so
// they use the stubbed copy. the describes before them keep the real one and keep shelling out
const stub = require('./stub_exec.js');

let InterfaceBasePlugin = require('../../plugins/interface/intf_base_plugin.js');
const StubbedInterfaceBasePlugin = stub.load(require.resolve('../../plugins/interface/intf_base_plugin.js'));

describe('Test ipv6 prefix renumbering', function(){
    const pdRecord = '/dev/shm/dhcpcd.pd_deprecated.eth9';
    const raRecord = '/dev/shm/dhcpcd.ra_deprecated.eth9';

    beforeEach(() => {
      this.plugin = new InterfaceBasePlugin("eth9");
      // an upstream /56 with 3000s left, plus an entry for an unrelated prefix
      fs.writeFileSync(pdRecord, '2001:db8:1::/56@3000,2001:db8:ff::/56@1200,');
      fs.writeFileSync(raRecord, '2001:db8:5::/64@900,');
    });

    afterEach(() => {
      for (const f of [pdRecord, raRecord, this.plugin._getOldPrefixFilePath()])
        try { fs.unlinkSync(f); } catch (err) {}
    });

    it('should reduce an address to its prefix', async() => {
      expect(this.plugin._getIPv6PrefixCidr('2001:db8:1:2::1/64')).to.be.equal('2001:db8:1:2::/64');
      expect(this.plugin._getIPv6PrefixCidr('not an address')).to.be.equal(null);
    });

    it('should parse ip addr show output', async() => {
      const stdout = [
        '5: br0    inet6 2001:db8:aa::1/64 scope global \\       valid_lft forever preferred_lft forever',
        '5: br0    inet6 2001:db8:bb::1/64 scope global deprecated \\       valid_lft 7195sec preferred_lft 0sec',
        ''
      ].join('\n');

      expect(this.plugin._parseIPv6AddrShow(stdout)).to.be.eql([
        {addr: '2001:db8:aa::1/64'},
        {addr: '2001:db8:bb::1/64'}
      ]);
      expect(this.plugin._parseIPv6AddrShow('')).to.be.eql([]);
    });

    it('should pick the prefix that just went away', async() => {
      const live = new Set(['2001:db8:9:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:7:1::1/64'}, {addr: '2001:db8:9:1::1/64'}], [], live);
      expect(picked.map(p => p.prefix)).to.be.eql(['2001:db8:7:1::/64']);
      // lifetime is left for the caller to resolve from the upstream lease
      expect(picked[0].expiresAt).to.be.equal(undefined);
    });

    it('should carry an already withdrawn prefix over a reapply that is not a renumbering', async() => {
      const live = new Set(['2001:db8:9:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:9:1::1/64'}],                       // nothing went away
        [{prefix: '2001:db8:7:1::/64', expiresAt: 2400}], live);
      expect(picked).to.be.eql([{prefix: '2001:db8:7:1::/64', expiresAt: 2400}]);
    });

    it('should keep the carried-over prefix alongside a new renumbering', async() => {
      const live = new Set(['2001:db8:a:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:9:1::1/64'}],                       // 9 just went away
        [{prefix: '2001:db8:7:1::/64', expiresAt: 2400}], live);  // 7 was already withdrawn
      expect(picked).to.be.eql([
        {prefix: '2001:db8:9:1::/64'},
        {prefix: '2001:db8:7:1::/64', expiresAt: 2400}
      ]);
    });

    it('should drop a carried-over prefix that is live again', async() => {
      const live = new Set(['2001:db8:7:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:7:1::1/64'}], [{prefix: '2001:db8:7:1::/64', expiresAt: 2400}], live);
      expect(picked).to.be.eql([]);
    });

    it('should pick nothing when there is nothing to deprecate', async() => {
      expect(this.plugin._selectPrefixesToDeprecate([], [], new Set())).to.be.eql([]);
      expect(this.plugin._selectPrefixesToDeprecate(null, null, new Set())).to.be.eql([]);
    });

    describe('withdrawn prefix record', () => {
      const now = () => Math.floor(Date.now() / 1000);

      beforeEach(() => {
        this.plugin.isLAN = () => true;
        this.plugin.isIPv6Enabled = () => true;
        this.plugin.configure({ipv6DelegateFrom: 'eth9'});
        this.live = [];
        this.plugin._getGlobalIPv6Addresses = async () => this.live;
      });

      it('should record a prefix that went away, bounded by the upstream lease', async() => {
        const before = now();
        await this.plugin._deprecateObsoleteIPv6Prefixes([{addr: '2001:db8:1:2::1/64'}]);
        const records = await this.plugin.getOldIPv6Prefixes();
        expect(records.map(r => r.prefix)).to.be.eql(['2001:db8:1:2::/64']);
        expect(records[0].expiresAt).to.be.within(before + 3000, now() + 3000);   // pdRecord says 3000s left
      });

      it('should not renew a withdrawn prefix on the next apply', async() => {
        fs.writeFileSync(this.plugin._getOldPrefixFilePath(), JSON.stringify([{prefix: '2001:db8:1:2::/64', expiresAt: now() + 100}]));
        const before = (await this.plugin.getOldIPv6Prefixes())[0].expiresAt;
        await this.plugin._deprecateObsoleteIPv6Prefixes([]);
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([{prefix: '2001:db8:1:2::/64', expiresAt: before}]);
      });

      it('should forget a prefix once it is live again', async() => {
        fs.writeFileSync(this.plugin._getOldPrefixFilePath(), JSON.stringify([{prefix: '2001:db8:1:2::/64', expiresAt: now() + 100}]));
        this.live = [{addr: '2001:db8:1:2::1/64'}];
        await this.plugin._deprecateObsoleteIPv6Prefixes([]);
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([]);
        expect(fs.existsSync(this.plugin._getOldPrefixFilePath())).to.be.equal(false);
      });

      it('should not report an expired prefix', async() => {
        fs.writeFileSync(this.plugin._getOldPrefixFilePath(), JSON.stringify([{prefix: '2001:db8:1:2::/64', expiresAt: now() - 1}]));
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([]);
      });

      it('should report nothing when there is no record', async() => {
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([]);
      });

      it('should not report an entry dnsmasq would refuse to start on', async() => {
        const good = {prefix: '2001:db8:1:2::/64', expiresAt: now() + 100};
        fs.writeFileSync(this.plugin._getOldPrefixFilePath(), JSON.stringify([
          good, null, {prefix: 5, expiresAt: now() + 100}, {prefix: 'nonsense', expiresAt: now() + 100},
          {prefix: '2001:db8:1:3::/64', expiresAt: 'soon'}, {prefix: '2001:db8:1:4::/64', expiresAt: now() + 100.5}
        ]));
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([good]);
        fs.writeFileSync(this.plugin._getOldPrefixFilePath(), '{"prefix": "2001:db8:1:2::/64"}');
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([]);
      });

      it('should forget the record when ipv6 is turned off', async() => {
        fs.writeFileSync(this.plugin._getOldPrefixFilePath(), JSON.stringify([{prefix: '2001:db8:1:2::/64', expiresAt: now() + 100}]));
        const stubbed = stub.build(StubbedInterfaceBasePlugin, "eth9", {enabled: true});
        stubbed.isIPv6Enabled = () => false;
        await stubbed.applyIpv6Settings();
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([]);
      });

      it('should record a renumbering through a reapply without putting the old address back', async() => {
        const stubbed = stub.build(StubbedInterfaceBasePlugin, "eth9", {enabled: true, ipv6DelegateFrom: "eth9"});
        stubbed.isLAN = () => true;
        stubbed.isIPv6Enabled = () => true;
        const lists = [[{addr: '2001:db8:1:2::1/64'}], [{addr: '2001:db8:1:7::1/64'}]];   // before the flush, after it
        stubbed._getGlobalIPv6Addresses = async () => lists.shift();
        stub.reset();
        await stubbed.flushIP(6);
        await stubbed._deprecateObsoleteIPv6Prefixes(stubbed._previousIP6s);
        expect((await stubbed.getOldIPv6Prefixes()).map(r => r.prefix)).to.be.eql(['2001:db8:1:2::/64']);
        expect(stub.matching("addr add")).to.be.eql([]);
      });

      it('should record nothing for a WAN', async() => {
        this.plugin.isLAN = () => false;
        await this.plugin._deprecateObsoleteIPv6Prefixes([{addr: '2001:db8:1:2::1/64'}]);
        expect(await this.plugin.getOldIPv6Prefixes()).to.be.eql([]);
      });
    });

    it('should give a statically configured prefix the full ceiling', async() => {
      this.plugin.configure({ipv6: '2001:db8:1:2::1/64'});
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(7200);
    });

    it('should use what is left of the upstream lease', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(3000);
    });

    it('should cap the upstream lease at the 2 hour ceiling', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      fs.writeFileSync(pdRecord, '2001:db8:1::/56@99999,');
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(7200);
    });

    it('should report zero when the upstream prefix is already gone', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      fs.writeFileSync(pdRecord, '2001:db8:1::/56@0,');
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(0);
    });

    it('should treat an unparseable record as unknown, not as expired', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      fs.writeFileSync(pdRecord, '2001:db8:1::/56@notanumber,');
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(7200);
    });

    it('should treat an empty lifetime as unknown, not as expired', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      // Number("") is 0, which would read as "the upstream prefix is already gone"
      fs.writeFileSync(pdRecord, '2001:db8:1::/56@,');
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(7200);
    });

    it('should ignore records for other prefixes', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      expect(await this.plugin._getDeprecationLifetime('2001:db8:99:1::/64')).to.be.equal(7200);
    });

    it('should fall back to the ceiling when there is no record at all', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      fs.unlinkSync(pdRecord);
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(7200);
    });

    it('should read the RA record for a passthrough network', async() => {
      this.plugin.configure({ipv6PassthroughFrom: 'eth9'});
      expect(await this.plugin._getDeprecationLifetime('2001:db8:5::/64')).to.be.equal(900);
    });

    it('should still advertise a withdrawal when the upstream lease is already expired', async() => {
      expect(this.plugin._clampDeprecationLifetime(0)).to.be.equal(120);
      expect(this.plugin._clampDeprecationLifetime(-5)).to.be.equal(120);
      expect(this.plugin._clampDeprecationLifetime(undefined)).to.be.equal(120);
    });

    it('should also floor a lifetime too short to survive dnsmasq conf regen + restart', async() => {
      expect(this.plugin._clampDeprecationLifetime(2)).to.be.equal(120);
      expect(this.plugin._clampDeprecationLifetime(119)).to.be.equal(120);
    });

    it('should leave a real remaining lifetime untouched', async() => {
      expect(this.plugin._clampDeprecationLifetime(900)).to.be.equal(900);
      expect(this.plugin._clampDeprecationLifetime(120)).to.be.equal(120);
    });

    it('should age a deprecation record by how long it has sat unread', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      const writtenAt = new Date((Date.now() / 1000 - 400) * 1000);
      fs.utimesSync(pdRecord, writtenAt, writtenAt);   // record was written 400s ago, not now
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(2600); // 3000 - 400
    });

    it('should never age a deprecation record below zero', async() => {
      this.plugin.configure({ipv6DelegateFrom: 'eth9'});
      const writtenAt = new Date((Date.now() / 1000 - 9999) * 1000);
      fs.utimesSync(pdRecord, writtenAt, writtenAt);
      expect(await this.plugin._getDeprecationLifetime('2001:db8:1:2::/64')).to.be.equal(0);
    });
});

describe('Test interface base dhcp6', function(){
    this.timeout(30000);

    before(async () => {
        this.plugin = new InterfaceBasePlugin("eth0");
        this.plugin.configure({dhcp6:{}});
        // _genDuid returns early, with no value, when the duid on disk already carries the type
        // being asked for, so the first case only generates from an empty file. the name to empty
        // is the per-interface one _getDuid reads
        await exec(`cat /dev/null | sudo tee ${r.getRuntimeFolder()}/dhcpcd-${this.plugin.name}.duid`).catch((err) => {});
    });

    after((done) => {
      done();
    });

    it('should generate duid', async()=> {
      let newDuid;
      let duid = await this.plugin._getDuid();
      log.debug("current duid", duid);

      newDuid = await this.plugin._genDuid('DUID-LLT');
      duid = await this.plugin._getDuid();
      log.debug('new DUID-LLT', duid);
      expect(duid).to.be.eql(newDuid);
      expect(duid).to.contains('00:01:');

      newDuid = await this.plugin._genDuid('DUID-LL');
      duid = await this.plugin._getDuid();
      log.debug('new DUID-LL', duid);
      expect(duid).to.be.eql(newDuid);
      expect(duid).to.contains('00:03:');

      newDuid = await this.plugin._genDuid('DUID-UUID');
      duid = await this.plugin._getDuid();
      log.debug('new DUID-UUID', duid);
      expect(duid).to.be.eql(newDuid);
      expect(duid).to.contains('00:04:');
    });

    it('should gen duid uuid', async() => {
      const t1 = await this.plugin._genDuidUuid();
      const t2 = await this.plugin._genDuidUuid();
      const duid = await fs.readFileAsync(`${r.getRuntimeFolder()}/dhcpcd-${this.plugin.name}.duid_uuid`, {encoding: "utf8"}).then((content) => content.trim()).catch((err) => null);
      log.debug("duid uuid generated", duid);
      expect(t1).to.be.equal(duid);
      expect(t2).to.be.equal(duid);
    });

    it('should reset duid', async() => {
      await this.plugin._resetDuid();
      let duidType = await this.plugin._getDuidType(await this.plugin._getDuid());
      const arch = await exec("uname -m", {encoding: 'utf8'}).then(result => result.stdout.trim()).catch((err) => {}); switch (arch) {
        case 'x86_64':
          expect(duidType).to.equal('DUID-UUID');
          break;
        case 'aarch64':
          expect(duidType).to.equal('DUID-LLT');
          break;
      }
    });

    it('should set a fixed duid and keep it', async() => {
      const fixed = '00:01:00:01:68:00:55:63:20:6d:31:41:00:08';
      expect(await this.plugin._setDuid(fixed)).to.be.equal(fixed);
      expect(await this.plugin._getDuid()).to.be.equal(fixed);
      // already in place: nothing written
      expect(await this.plugin._setDuid(fixed)).to.be.undefined;
      expect(await this.plugin._getDuid()).to.be.equal(fixed);
    });

    it('should drop a fixed duid once the config no longer sets one', async() => {
      const fixed = '00:01:00:01:68:00:55:63:20:6d:31:41:00:08';
      await this.plugin._setDuid(fixed);
      expect(await this.plugin._hasFixedDuid()).to.be.true;
      await this.plugin._clearFixedDuid();
      expect(await this.plugin._hasFixedDuid()).to.be.false;
      // marked even when the duid on disk already matches
      await exec(`echo 00:03:00:01:20:6d:31:41:00:09 | sudo tee ${r.getRuntimeFolder()}/dhcpcd-${this.plugin.name}.duid`);
      expect(await this.plugin._setDuid('00:03:00:01:20:6d:31:41:00:09')).to.be.undefined;
      const wasFixed = await this.plugin._hasFixedDuid();
      expect(wasFixed).to.be.true;
      await this.plugin._clearFixedDuid();
      // same type as on disk, still regenerated: the one on disk was not this box's own
      const own = await this.plugin._genDuid('DUID-LL', wasFixed);
      expect(own).to.be.a('string');
      expect(await this.plugin._getDuid()).to.be.equal(own);
    });

    it('should get duid type', async() => {
      expect(this.plugin._getDuidType('00:01:00:01:66:97:49:e4:20:6d:31:01:2b:43')).to.be.equal('DUID-LLT');
      expect(this.plugin._getDuidType('00:03:00:01:20:6d:31:01:2b:43')).to.be.equal('DUID-LL');
      expect(this.plugin._getDuidType('00:04:7e:89:20:22:89:15:45:b8:ac:05:3c:68:2b:08:04:8f')).to.be.equal('DUID-UUID');
    });

    it('should get link speed', async() => {
      const speed = await this.plugin.linkSpeed();
      log.debug(this.plugin.name,"speed:", speed);
      expect(isNaN(speed)).to.be.equal(false);
    });

});


  describe('Test interface base dns', function(){
    this.timeout(30000);

    before(async () => {
        this.plugin = new InterfaceBasePlugin("eth0");
        this.plugin.configure({dhcp6:{}, dhcp:true});
    });

    after(async () => {
    });

    it('should config dns6', async() => {
      await this.plugin.configure({dns6Servers: ["2606:4700:4700::1111", "2001:4860:4860::8888"], dhcp:false});
      await this.plugin.applyDnsSettings();
      log.debug("dns6", await this.plugin.getOrigDNS6Nameservers());
      log.debug("resolv.conf\n", await exec("cat /etc/resolv.conf").then(ret => ret.stdout.trim()).catch( (err) => {log.error(err.message)}));
    });

    it('should dhcp dns6', async() => {
      await this.plugin.configure({dhcp:true});
      await this.plugin.applyDnsSettings();
      log.debug("dns6", await this.plugin.getOrigDNS6Nameservers());
      log.debug("resolv.conf\n", await exec("cat /etc/resolv.conf").then(ret => ret.stdout.trim()).catch( (err) => {log.error(err.message)}));
    });

    it.skip('should get dns result', async() => {
      const config = await exec('redis-cli -n 1 get sysdb:networkConfig | jq -c .interface.phy.eth0').then(r => r.stdout.trim()).catch((err) => {return '{dhcp:true, extra:{}}'}) ;
      await this.plugin.configure(JSON.parse(config));
      const ip6s = await this.plugin.getIPv6Addresses();
      const dns6 = await this.plugin.getOrigDNS6Nameservers();

      const result = await this.plugin._getDNSResult("archlinux.org", ip6s.pop().split('/')[0], dns6[0], false, 6);
      log.debug("dig dns result:", result);
      // expect(result).to.be.equal("95.217.163.246");
    });

    it('should run dns test', async() => {
      const results = await this.plugin.getDNSResult("archlinux.org", false);
      log.debug("dig dns result:", results);
      // expect(result).to.be.equal(["95.217.163.246","95.217.163.246"]);
    });

    it('should preserve link-local ipv6 dns in the general helper', async() => {
      const plugin = new InterfaceBasePlugin("wlan0");
      plugin.configure({ dhcp: true, dhcp6: {} });

      const originalGetDNSNameservers = plugin.getDNSNameservers;
      plugin.getDNSNameservers = async () => ([
        'fe80::6057:c8ff:fe51:5764%wlan0',
        '2606:4700:4700::1111',
        'not-an-ip'
      ]);

      try {
        expect(await plugin.getDns6Nameservers()).to.deep.equal([
          'fe80::6057:c8ff:fe51:5764%wlan0',
          '2606:4700:4700::1111'
        ]);
      } finally {
        plugin.getDNSNameservers = originalGetDNSNameservers;
      }
    });

    it('should ignore scoped link-local ipv6 dns when updating dns routes', async() => {
      const plugin = new InterfaceBasePlugin("wlan0");
      plugin.configure({ dhcp: true, dhcp6: {} });

      const originalRemoveOldRouteForDNS = plugin._removeOldRouteForDNS;
      const originalUpdateDnsRouteCache = plugin._updateDnsRouteCache;
      const originalGetDns4Nameservers = plugin.getDns4Nameservers;
      const originalGetRoutableDns6Nameservers = plugin.getRoutableDns6Nameservers;
      const originalGetInterfaceGWIP = routing.getInterfaceGWIP;
      const originalAddRouteToTable = routing.addRouteToTable;

      const routeCalls = [];
      plugin._removeOldRouteForDNS = async () => {};
      plugin._updateDnsRouteCache = () => {};
      plugin.getDns4Nameservers = async () => ['172.20.10.1'];
      plugin.getRoutableDns6Nameservers = async () => ['2606:4700:4700::1111'];
      routing.getInterfaceGWIP = async (intf, af) => {
        expect(intf).to.equal('wlan0');
        return af === 4 ? '172.20.10.254' : 'fe80::1';
      };
      routing.addRouteToTable = async (...args) => {
        routeCalls.push(args);
      };

      try {
        await plugin.updateRouteForDNS();
      } finally {
        plugin._removeOldRouteForDNS = originalRemoveOldRouteForDNS;
        plugin._updateDnsRouteCache = originalUpdateDnsRouteCache;
        plugin.getDns4Nameservers = originalGetDns4Nameservers;
        plugin.getRoutableDns6Nameservers = originalGetRoutableDns6Nameservers;
        routing.getInterfaceGWIP = originalGetInterfaceGWIP;
        routing.addRouteToTable = originalAddRouteToTable;
      }

      expect(routeCalls).to.deep.equal([
        ['172.20.10.1', '172.20.10.254', 'wlan0', 'wlan0_default', null, 4, true],
        ['2606:4700:4700::1111', 'fe80::1', 'wlan0', 'wlan0_default', null, 6, true]
      ]);
    });
  });

  describe('Test interface base mcproxy config for ipv6PassthroughFrom', function(){
    it('should derive a distinct routing table number per LAN bridge', () => {
      expect(new InterfaceBasePlugin("br0")._mcproxyTableNumber()).to.equal(1);
      expect(new InterfaceBasePlugin("br1")._mcproxyTableNumber()).to.equal(2);
      expect(new InterfaceBasePlugin("br2")._mcproxyTableNumber()).to.equal(3);
      // an interface name with no trailing digit can't be mapped to a table number
      expect(new InterfaceBasePlugin("eth")._mcproxyTableNumber()).to.be.null;
      // non-bridge interfaces are rejected even with a trailing digit, so they can never
      // collide with an unrelated bridge's table number (e.g. eth0 vs br0)
      expect(new InterfaceBasePlugin("eth0")._mcproxyTableNumber()).to.be.null;
    });

    it('should derive a distinct table number per bond and per VLAN-on-bond, even when the VLAN tag repeats across bonds', () => {
      const bond0vlan100 = new InterfaceBasePlugin("bond0.100")._mcproxyTableNumber();
      const bond1vlan100 = new InterfaceBasePlugin("bond1.100")._mcproxyTableNumber();
      expect(bond0vlan100).to.not.equal(bond1vlan100);
      expect(bond0vlan100).to.equal(2000100);
      expect(bond1vlan100).to.equal(2010100);

      expect(new InterfaceBasePlugin("bond0")._mcproxyTableNumber()).to.equal(1000000);
      expect(new InterfaceBasePlugin("bond1")._mcproxyTableNumber()).to.equal(1000001);

      // plain bonds must not collide with VLANs-on-bonds either
      expect(new InterfaceBasePlugin("bond0")._mcproxyTableNumber())
        .to.not.equal(new InterfaceBasePlugin("bond0.100")._mcproxyTableNumber());
    });

    it('should write a pinstance config bound to the assigned table', async () => {
      const plugin = new InterfaceBasePlugin("br0");
      plugin.configure({});
      const confDir = `${r.getUserConfigFolder()}/mcproxy`;
      const confPath = `${confDir}/br0.conf`;
      await fs.promises.mkdir(confDir, { recursive: true });
      await plugin._writeMcproxyConfigFile("eth1", "br0", 1);
      const content = await fs.promises.readFile(confPath, { encoding: "utf8" });
      expect(content).to.equal("protocol MLDv2;\npinstance \"br0\"(1): \"eth1\" ==> \"br0\";\n");
      await fs.promises.unlink(confPath).catch(() => {});
      await fs.promises.rmdir(confDir).catch(() => {});
    });
  });

  describe('Test interface base route for ipv6PassthroughFrom', function(){
    before(() => {
      this.origAddRouteToTable = routing.addRouteToTable;
      this.origRemoveRouteFromTable = routing.removeRouteFromTable;
      routing.addRouteToTable = async (...args) => { this.added.push(args); };
      routing.removeRouteFromTable = async () => {};
    });

    after(() => {
      routing.addRouteToTable = this.origAddRouteToTable;
      routing.removeRouteFromTable = this.origRemoveRouteFromTable;
    });

    it('should route the passthrough /64 to the bridge ahead of the WAN on-link route', async () => {
      this.added = [];
      const plugin = stub.build(StubbedInterfaceBasePlugin, "br9", {ipv6PassthroughFrom: "eth9"});
      plugin._getIpv6PassthroughPrefix64Upper = async () => "2001:0db8:0000:0001";
      await plugin.changeRoutingTables();
      const toWanLocal = this.added.filter(args => args[3] === "eth9_local");
      expect(toWanLocal).to.be.eql([["2001:0db8:0000:0001::/64", null, "br9", "eth9_local", 1, 6]]);
    });
  });

  describe('Test interface base dhcp6 prefix delegation', function(){
    this.timeout(30000);

    // pdSize, numOfPDs and pdHints are all written into dhcpcd.conf, which is line-oriented, and
    // numOfPDs also bounds the loop that builds those lines
    const confPath = path.join(os.tmpdir(), `firerouter_test_dhcpcd6_${process.pid}.conf`);

    const generate = async (dhcp6) => {
      stub.reset();
      const plugin = stub.build(StubbedInterfaceBasePlugin, "eth0", {enabled: true, dhcp6});
      plugin._getDHCPCD6ConfigPath = () => confPath;
      plugin._resetDuid = async () => {};
      await fs.unlinkAsync(confPath).catch(() => {});
      let threw = false;
      await plugin.applyIpv6Settings().catch(() => { threw = true; });
      const content = await fs.readFileAsync(confPath, {encoding: "utf8"}).catch(() => null);
      return {threw, content, pdOpts: content ? content.split("\n").filter(l => l.includes("ia_pd")) : []};
    };

    before(() => {
      this.origSetValue = sysctl.setValue;
      this.origAddRouteToTable = routing.addRouteToTable;
      sysctl.setValue = async () => {};
      routing.addRouteToTable = async () => {};
    });

    after(async () => {
      sysctl.setValue = this.origSetValue;
      routing.addRouteToTable = this.origAddRouteToTable;
      await fs.unlinkAsync(confPath).catch(() => {});
    });

    it('should fall back to a single ia_pd when numOfPDs is absent or unparseable', async() => {
      for (const numOfPDs of ["Infinity", -1, 2.5, "not-a-number"]) {
        const {pdOpts} = await generate({numOfPDs});
        log.debug(`numOfPDs ${JSON.stringify(numOfPDs)}`, pdOpts);
        expect(pdOpts.length, `numOfPDs ${JSON.stringify(numOfPDs)} should fall back to a single ia_pd`).to.be.equal(1);
      }
    });

    it('should honour a prefix count a saved config can already carry', async() => {
      // the app caps at 8 and nothing else bounds this, so a larger saved count has to reach
      // dhcpcd as configured rather than be quietly reduced to one
      for (const numOfPDs of [8, 20, "20", 4096]) {
        const {threw, pdOpts} = await generate({numOfPDs});
        expect(threw, `numOfPDs ${JSON.stringify(numOfPDs)} should be accepted`).to.be.false;
        expect(pdOpts.length, `numOfPDs ${JSON.stringify(numOfPDs)} was not honoured`).to.be.equal(Number(numOfPDs));
      }
    });

    it('should refuse a prefix count past the generation ceiling', async() => {
      for (const numOfPDs of [4097, "4097", 1e9, "1e9"]) {
        const {threw, content} = await generate({numOfPDs});
        log.debug(`numOfPDs ${JSON.stringify(numOfPDs)} threw=${threw}`);
        expect(threw, `numOfPDs ${JSON.stringify(numOfPDs)} should be rejected`).to.be.true;
        expect(content, `no dhcpcd.conf should be written for numOfPDs ${JSON.stringify(numOfPDs)}`).to.be.null;
      }
    });

    it('should refuse a pdSize that is not an integer up to 64', async() => {
      for (const pdSize of ["56\nnohook resolv.conf", 65, "Infinity", 2.5]) {
        const {threw, content} = await generate({numOfPDs: 1, pdSize});
        expect(threw, `pdSize ${pdSize} should be rejected`).to.be.true;
        expect(content, 'no dhcpcd.conf should be written').to.be.null;
      }
    });

    it('should refuse a pdHint holding a line break', async() => {
      const {threw, content} = await generate({numOfPDs: 1, pdHints: ["2001:db8::/56\nnohook resolv.conf"]});
      expect(threw, 'a pdHint with a line break should be rejected').to.be.true;
      expect(content, 'no dhcpcd.conf should be written').to.be.null;
    });

    it('should not let a pd hint splice the template into the config', async() => {
      // $& $` $' are String.replace substitution patterns, not control characters, so they pass
      // every check that looks for a control character and reach the template sink intact
      for (const hint of ["::/56 $'script /tmp/pwn$'#", "::/56 $`script /tmp/pwn$`#", "::/56 $&script /tmp/pwn"]) {
        const {content} = await generate({numOfPDs: 1, pdHints: [hint]});
        expect(content, `no dhcpcd.conf written for ${hint}`).to.not.be.null;
        log.debug(hint, content);
        const directives = content.split("\n").filter(l => /^\s*(script|hook|env|interface|nohook)\b/.test(l));
        expect(directives, `${hint} added a dhcpcd directive`).to.deep.equal([]);
        expect(content, `${hint} was not inserted literally`).to.contain(`ia_pd 1/${hint} not_exist/1`);
      }
    });

    it('should still generate the requested prefix delegations', async() => {
      const withSize = await generate({numOfPDs: 3, pdSize: 56});
      expect(withSize.pdOpts).to.deep.equal([
        "ia_pd 1/::/56 not_exist/1",
        "ia_pd 2/::/56 not_exist/1",
        "ia_pd 3/::/56 not_exist/1"
      ]);
      const withHints = await generate({numOfPDs: 2, pdHints: ["2001:db8::/56", "2001:db8:1::/60"]});
      expect(withHints.pdOpts).to.deep.equal([
        "ia_pd 1/2001:db8::/56 not_exist/1",
        "ia_pd 2/2001:db8:1::/60 not_exist/1"
      ]);
      const bare = await generate({});
      expect(bare.pdOpts).to.deep.equal(["ia_pd 1 not_exist/1"]);
    });
  });

  describe('Test interface base dhcp6 fixed duid', function(){
    this.timeout(30000);

    const confPath = path.join(os.tmpdir(), `firerouter_test_dhcpcd6_duid_${process.pid}.conf`);
    const markerPath = path.join(os.tmpdir(), `firerouter_test_duid_fixed_${process.pid}`);

    // runs applyIpv6Settings with the duid helpers replaced by recorders; gen returns what
    // _genDuid would, per type
    const apply = async (dhcp6, {marked = false, gen = () => undefined} = {}) => {
      stub.reset();
      const plugin = stub.build(StubbedInterfaceBasePlugin, "eth0", {enabled: true, dhcp6});
      plugin._getDHCPCD6ConfigPath = () => confPath;
      plugin._getFixedDuidMarkerPath = () => markerPath;
      const calls = [];
      plugin._setDuid = async (duid) => { calls.push(["set", duid]); };
      plugin._genDuid = async (type, force) => { calls.push(["gen", type, force]); return gen(type); };
      plugin._resetDuid = async (force) => { calls.push(["reset", force]); return gen("default"); };
      await fs.unlinkAsync(confPath).catch(() => {});
      await fs.unlinkAsync(markerPath).catch(() => {});
      if (marked)
        await fs.writeFileAsync(markerPath, "00:03:00:01:20:6d:31:41:00:09");
      let threw = false;
      await plugin.applyIpv6Settings().catch(() => { threw = true; });
      const content = await fs.readFileAsync(confPath, {encoding: "utf8"}).catch(() => null);
      const stillMarked = await fs.accessAsync(markerPath).then(() => true).catch(() => false);
      return {threw, content, calls, stillMarked};
    };

    before(() => {
      this.origSetValue = sysctl.setValue;
      this.origAddRouteToTable = routing.addRouteToTable;
      sysctl.setValue = async () => {};
      routing.addRouteToTable = async () => {};
    });

    after(async () => {
      sysctl.setValue = this.origSetValue;
      routing.addRouteToTable = this.origAddRouteToTable;
      await fs.unlinkAsync(confPath).catch(() => {});
      await fs.unlinkAsync(markerPath).catch(() => {});
    });

    it('should use a fixed duid over the duid type', async() => {
      const {threw, calls} = await apply({duid: "00:01:00:01:68:00:55:63:20:6D:31:41:00:08", duidType: "DUID-LL"});
      expect(threw).to.be.false;
      expect(calls).to.deep.equal([["set", "00:01:00:01:68:00:55:63:20:6d:31:41:00:08"]]);
    });

    it('should refuse an invalid duid before writing anything', async() => {
      for (const duid of ["00:01:00:01; reboot", "00:05:00:01", "", 1]) {
        const {threw, content, calls} = await apply({duid});
        expect(threw, `duid ${JSON.stringify(duid)} should be rejected`).to.be.true;
        expect(content, 'no dhcpcd.conf should be written').to.be.null;
        expect(calls).to.deep.equal([]);
      }
    });

    it('should leave the duid alone when none was ever fixed', async() => {
      const {calls, stillMarked} = await apply({duidType: "DUID-LL"});
      expect(calls).to.deep.equal([["gen", "DUID-LL", false]]);
      expect(stillMarked).to.be.false;
    });

    it('should replace a fixed duid once the config drops it', async() => {
      const {calls, stillMarked} = await apply({duidType: "DUID-LL"}, {marked: true, gen: () => "00:03:00:01:20:6d:31:41:00:0a"});
      expect(calls).to.deep.equal([["gen", "DUID-LL", true]]);
      expect(stillMarked).to.be.false;
    });

    it('should fall back to the default type when the configured one cannot be generated', async() => {
      const {calls, stillMarked} = await apply({duidType: "DUID-EN"}, {marked: true, gen: (type) => type === "default" ? "00:04:ab" : undefined});
      expect(calls).to.deep.equal([["gen", "DUID-EN", true], ["reset", true]]);
      expect(stillMarked).to.be.false;
    });

    it('should keep the mark when no duid of its own could be generated', async() => {
      const {calls, stillMarked} = await apply({}, {marked: true});
      expect(calls).to.deep.equal([["reset", true], ["reset", true]]);
      expect(stillMarked).to.be.true;
    });
  });

  describe('Test interface base http test url', function(){
    this.timeout(30000);

    // the hostname parsed out of httpTestURL is a dig operand, and execFile keeps it out of a
    // shell but not out of dig's own option parsing
    const digCommand = async (httpTestURL) => {
      stub.reset();
      const plugin = stub.build(StubbedInterfaceBasePlugin, "eth0", {enabled: true, extra: {httpTestURL}});
      plugin.isWAN = () => true;
      plugin.getDNSNameservers = async () => ["1.1.1.1"];
      plugin.getIPv4Addresses = async () => ["192.0.2.1/24"];
      plugin.getIPv6Addresses = async () => [];
      await plugin.checkHttpStatus().catch(() => {});
      return stub.matching("dig ")[0] || null;
    };

    it('should keep a hostname that is not a dns name out of dig', async() => {
      for (const url of ["http://-felection.example/", "http://x$(id).example/", "http://a&b.example/"]) {
        const cmd = await digCommand(url);
        log.debug(url, cmd);
        expect(cmd, `no dig command built for ${url}`).to.not.be.null;
        // the operand is dig's last argument. url.parse cuts a label at the first character it
        // rejects and which characters those are moves with the node version - on node 12
        // "x$(id).example" arrives as "x" - so what has to hold is that whatever reaches dig is a
        // dns name, not which hostname it turned out to be
        const operand = cmd.trim().split(/\s+/).pop();
        expect(util.isValidDNSName(operand), `${url} reached dig as ${operand}`).to.be.true;
      }
    });

    it('should honor a legitimate http test url', async() => {
      const cmd = await digCommand("http://captive.example.com/generate_204");
      log.debug("cmd", cmd);
      expect(cmd).to.contain("captive.example.com");
    });
  });

  describe('Test interface base OSI exception for a captive portal', function(){
    this.timeout(30000);

    // the http status a wan reports, with the dns lookup and curl stubbed out
    const check = async (curlOutput, name = "eth0", fireMainStarted = true) => {
      stub.reset();
      if (curlOutput !== null)
        stub.outputFor("curl ", curlOutput);
      else
        stub.failOn("curl ");
      const plugin = stub.build(StubbedInterfaceBasePlugin, name, {enabled: true});
      plugin.isWAN = () => true;
      plugin._isFireMainStarted = async () => fireMainStarted;
      plugin.getDNSResult = async () => "192.0.2.10";
      return plugin.checkHttpStatus("http://captive.example.com");
    };
    const osiCalls = () => stub.matching("ipset");

    // a redirect also publishes a bluetooth control message, which would wait on redis off-box
    const pclient = require('../../util/redis_manager.js').getPublishClient();
    const origPublish = pclient.publishAsync;
    before(() => { pclient.publishAsync = async () => 0; });
    after(() => { pclient.publishAsync = origPublish; });

    it('should let both address families out of the wan, and DNS to the box, skip OSI on a redirect', async() => {
      const result = await check("302,http://portal.example.com/", "wlan0");
      expect(result.statusCode).to.equal(302);
      expect(osiCalls()).to.eql([
        "sudo ipset add -! osi_exception_set 0.0.0.0/1,wlan0 timeout 600",
        "sudo ipset add -! osi_exception_set 128.0.0.0/1,wlan0 timeout 600",
        "sudo ipset add -! osi_exception_set6 ::/1,wlan0 timeout 600",
        "sudo ipset add -! osi_exception_set6 8000::/1,wlan0 timeout 600",
        "sudo ipset add -! osi_dns_exception_knob 0.0.0.0/1 timeout 600",
        "sudo ipset add -! osi_dns_exception_knob 128.0.0.0/1 timeout 600",
        "sudo ipset add -! osi_dns_exception_knob6 ::/1 timeout 600",
        "sudo ipset add -! osi_dns_exception_knob6 8000::/1 timeout 600",
      ]);
    });

    it('should apply to a wired wan as well', async() => {
      await check("302,http://portal.example.com/", "eth0");
      const wanCalls = osiCalls().filter(c => c.includes("osi_exception_set"));
      expect(wanCalls).to.have.lengthOf(4);
      expect(wanCalls.every(c => c.includes(",eth0 "))).to.be.true;
    });

    it('should drop the exception once the portal is passed', async() => {
      await check("204,", "wlan0");
      expect(osiCalls()).to.eql([
        "sudo ipset del -! osi_exception_set 0.0.0.0/1,wlan0",
        "sudo ipset del -! osi_exception_set 128.0.0.0/1,wlan0",
        "sudo ipset del -! osi_exception_set6 ::/1,wlan0",
        "sudo ipset del -! osi_exception_set6 8000::/1,wlan0",
        "sudo ipset del -! osi_dns_exception_knob 0.0.0.0/1",
        "sudo ipset del -! osi_dns_exception_knob 128.0.0.0/1",
        "sudo ipset del -! osi_dns_exception_knob6 ::/1",
        "sudo ipset del -! osi_dns_exception_knob6 8000::/1",
      ]);
    });

    it('should leave the exception alone when the check got no answer or an error status', async() => {
      for (const output of [null, "000,", "503,"])
        await check(output);
      expect(osiCalls()).to.eql([]);
    });

    describe('VPN client dns confs', () => {
      const DNSPlugin = require('../../plugins/dns/dns_plugin.js');
      const origRemove = DNSPlugin.removeVPNClientDnsConfs;
      let removals;
      beforeEach(() => {
        removals = 0;
        DNSPlugin.removeVPNClientDnsConfs = async () => { removals++; return []; };
      });
      after(() => { DNSPlugin.removeVPNClientDnsConfs = origRemove; });

      it('should remove them on a redirect before firemain has started', async() => {
        await check("302,http://portal.example.com/", "wlan0", false);
        expect(removals).to.equal(1);
      });

      it('should keep them once firemain has started', async() => {
        await check("302,http://portal.example.com/", "wlan0", true);
        expect(removals).to.equal(0);
      });

      it('should keep them when there is no portal', async() => {
        await check("204,", "wlan0", false);
        expect(removals).to.equal(0);
      });
    });

    it('should count a portal it found as a change of the interface, no portal not', async() => {
      for (const [output, counted] of [["302,http://portal.example.com/", 1], ["204,", 0]]) {
        stub.reset();
        stub.outputFor("curl ", output);
        const plugin = stub.build(StubbedInterfaceBasePlugin, "eth0", {enabled: true});
        plugin.isWAN = () => true;
        plugin._isFireMainStarted = async () => true;
        plugin.getDNSResult = async () => "192.0.2.10";
        await plugin.checkHttpStatus("http://captive.example.com");
        expect(plugin.stateChangeCount || 0, output).to.equal(counted);
      }
    });

    describe('captive check page content', () => {
      const PAGE = "<html><body>FIREWALLA SUCCESS</body></html>\n";
      const checkContent = async (curlOutput) => {
        stub.reset();
        stub.outputFor("curl ", curlOutput);
        const plugin = stub.build(StubbedInterfaceBasePlugin, "eth0", {enabled: true});
        plugin.isWAN = () => true;
        plugin._isFireMainStarted = async () => true;
        plugin.getDNSResult = async () => "192.0.2.10";
        return plugin.checkHttpStatus("http://captive.example.com", 200, PAGE);
      };

      it('should read the body from curl output, not from a file', async() => {
        const result = await checkContent(`${PAGE}\n200,`);
        expect(result.statusCode).to.equal(200);
        expect(result.contentMismatch).to.be.false;
        expect(stub.matching("curl ")[0]).to.contain(" -o - ");
      });

      it('should take a page that does not match as a redirect', async() => {
        const result = await checkContent("<html>login</html>\n200,");
        expect(result.contentMismatch).to.be.true;
        expect(result.statusCode).to.equal(302);
        expect(result.redirectURL).to.equal("http://captive.example.com");
      });

      it('should take an oversized body as a redirect without reading it', async() => {
        const result = await checkContent(`${"A".repeat(1024 * 1024)}\n200,`);
        expect(result.contentMismatch).to.be.true;
        expect(result.statusCode).to.equal(302);
        expect(result.redirectURL).to.equal("http://captive.example.com");
      });

      it('should not take another curl failure as oversized, whatever the message says', async() => {
        const result = await checkContent(() => {
          throw Object.assign(new Error("Command failed `curl http://maxBuffer.example.com`"), {code: 28});
        });
        expect(result).to.be.null;
      });

      it('should keep the redirect url of a portal that answers with a redirect', async() => {
        const result = await checkContent("<html>moved</html>\n302,http://portal.example.com/");
        expect(result.statusCode).to.equal(302);
        expect(result.redirectURL).to.equal("http://portal.example.com/");
      });
    });

    it('should still return the result and try every entry when ipset fails', async() => {
      stub.reset();
      stub.outputFor("curl ", "302,http://portal.example.com/");
      stub.failOn("ipset");
      const plugin = stub.build(StubbedInterfaceBasePlugin, "eth0", {enabled: true});
      plugin.isWAN = () => true;
      plugin._isFireMainStarted = async () => true;
      plugin.getDNSResult = async () => "192.0.2.10";
      const result = await plugin.checkHttpStatus("http://captive.example.com");
      expect(result.statusCode).to.equal(302);
      expect(osiCalls()).to.have.lengthOf(8);
    });
  });

  describe('Test interface base sys opts', function(){
    // a model of the sysfs symlinks around bond0, enough for realpath to lead out of its directory
    const links = {
      "/sys/class/net/bond0": "/sys/devices/virtual/net/bond0",
      "/sys/class/net/eth1": "/sys/devices/platform/eth1/net/eth1",
      "/sys/devices/virtual/net/bond0/subsystem": "/sys/class/net",
    };
    const files = [
      "/sys/devices/virtual/net/bond0/mtu",
      "/sys/devices/virtual/net/bond0/bonding/xmit_hash_policy",
      "/sys/devices/platform/eth1/net/eth1/mtu",
    ];
    const exists = (p) => files.some(f => f === p || f.startsWith(`${p}/`)) || Object.values(links).includes(p);
    const fakeRealpath = async (p) => {
      let cur = "";
      for (const seg of p.split("/").filter(s => s && s !== ".")) {
        cur = seg === ".." ? path.posix.dirname(cur || "/") : `${cur}/${seg}`;
        while (links[cur])
          cur = links[cur];
      }
      if (!exists(cur))
        throw Object.assign(new Error(`ENOENT: ${p}`), {code: "ENOENT"});
      return cur;
    };

    const writes = async (name, sysOpts) => {
      stub.reset();
      const plugin = stub.build(StubbedInterfaceBasePlugin, name, {enabled: true, sysOpts});
      await plugin.setSysOpts();
      // recorded as `sudo bash -c <script> bash <value> <path>`, keep the value and the path
      return stub.matching("sudo bash -c").map(c => c.split(" ").slice(-2).join(" "));
    };

    before(() => {
      this.origRealpath = fs.realpathAsync;
      fs.realpathAsync = fakeRealpath;
    });

    after(() => {
      fs.realpathAsync = this.origRealpath;
    });

    it('should write a sys opt in a subdirectory of the interface', async() => {
      expect(await writes("bond0", {"bonding/xmit_hash_policy": "layer3+4", "mtu": "1500"})).to.deep.equal([
        "layer3+4 /sys/devices/virtual/net/bond0/bonding/xmit_hash_policy",
        "1500 /sys/devices/virtual/net/bond0/mtu",
      ]);
    });

    it('should not write outside the interface directory', async() => {
      for (const key of ["../eth1/mtu", "bonding/../../eth1/mtu", "subsystem/eth1/mtu", "/etc/passwd", "bonding/no_such_attr"]) {
        expect(await writes("bond0", {[key]: "1"}), `${key} was written`).to.deep.equal([]);
      }
    });

    it('should write nothing for an interface that is not present', async() => {
      expect(await writes("bond9", {"mtu": "1500"})).to.deep.equal([]);
    });
  });

describe('Test interface base wan arp filtering', function(){
  const routingStubs = ["initializeInterfaceRoutingTables", "createInterfaceRoutingRules",
    "createInterfaceGlobalRoutingRules", "createCustomizedRoutingTable", "createPolicyRoutingRule"];
  const orig = {};
  let writes;

  before(() => {
    for (const name of routingStubs) {
      orig[name] = routing[name];
      routing[name] = async () => 1;
    }
    // util/sysctl.js is cached before stub.load, so it has to be stubbed here
    this.origSetValue = sysctl.setValue;
    sysctl.setValue = async (key, value) => { writes.push(`${key}=${value}`); };
  });

  after(() => {
    Object.assign(routing, orig);
    sysctl.setValue = this.origSetValue;
  });

  const arpWrites = async (config) => {
    stub.reset();
    writes = [];
    const plugin = stub.build(StubbedInterfaceBasePlugin, "eth9", Object.assign({enabled: true}, config));
    await plugin.prepareEnvironment();
    return writes;
  };
  const level = (value) => [`net.ipv4.conf.eth9.arp_announce=${value}`, `net.ipv4.conf.eth9.arp_ignore=${value}`];

  it('should filter arp on a static wan', async() => {
    for (const ipv4 of ["203.0.113.2/24", "203.0.113.2/32"])
      expect(await arpWrites({ipv4, gateway: "203.0.113.1"}), ipv4).to.deep.equal(level(1));
  });

  it('should leave a dhcp wan to the dhclient hook', async() => {
    expect(await arpWrites({dhcp: {}})).to.deep.equal(level(0));
  });
});
