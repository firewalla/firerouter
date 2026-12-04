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
      for (const f of [pdRecord, raRecord])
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
        {addr: '2001:db8:aa::1/64', validLft: null},
        {addr: '2001:db8:bb::1/64', validLft: 7195}
      ]);
      expect(this.plugin._parseIPv6AddrShow('')).to.be.eql([]);
    });

    it('should parse the device and the deprecated flag of an ip addr show line', async() => {
      const line = (flags, lft) => `5: br0    inet6 2001:db8:aa::1/64 scope global ${flags}\\       valid_lft ${lft} preferred_lft 0sec`;
      expect(this.plugin._parseIPv6AddrLine(line('deprecated ', '7195sec')))
        .to.be.eql({dev: 'br0', addr: '2001:db8:aa::1/64', validLft: 7195, deprecated: true});
      expect(this.plugin._parseIPv6AddrLine(line('', 'forever')))
        .to.be.eql({dev: 'br0', addr: '2001:db8:aa::1/64', validLft: null, deprecated: false});
    });

    it('should pick the prefix that just went away', async() => {
      const live = new Set(['2001:db8:9:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:7:1::1/64'}, {addr: '2001:db8:9:1::1/64'}], [], live);
      expect(picked.map(p => p.prefix)).to.be.eql(['2001:db8:7:1::/64']);
      // lifetime is left for the caller to resolve from the upstream lease
      expect(picked[0].expiresAt).to.be.equal(undefined);
    });

    it('should carry an already deprecated prefix over a reapply that is not a renumbering', async() => {
      const live = new Set(['2001:db8:9:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:9:1::1/64'}],                       // nothing went away
        [{addr: '2001:db8:7:1::1/64', expiresAt: 2400}], live);
      expect(picked).to.be.eql([{addr: '2001:db8:7:1::1/64', prefix: '2001:db8:7:1::/64', expiresAt: 2400}]);
    });

    it('should keep the carried-over prefix alongside a new renumbering', async() => {
      const live = new Set(['2001:db8:a:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:9:1::1/64'}],                       // 9 just went away
        [{addr: '2001:db8:7:1::1/64', expiresAt: 2400}], live);  // 7 was already deprecated
      expect(picked).to.be.eql([
        {addr: '2001:db8:9:1::1/64', prefix: '2001:db8:9:1::/64'},
        {addr: '2001:db8:7:1::1/64', prefix: '2001:db8:7:1::/64', expiresAt: 2400}
      ]);
    });

    it('should drop a carried-over prefix that is live again', async() => {
      const live = new Set(['2001:db8:7:1::/64']);
      const picked = this.plugin._selectPrefixesToDeprecate(
        [{addr: '2001:db8:7:1::1/64'}], [{addr: '2001:db8:7:1::1/64', expiresAt: 2400}], live);
      expect(picked).to.be.eql([]);
    });

    it('should pick nothing when there is nothing to deprecate', async() => {
      expect(this.plugin._selectPrefixesToDeprecate([], [], new Set())).to.be.eql([]);
      expect(this.plugin._selectPrefixesToDeprecate(null, null, new Set())).to.be.eql([]);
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
        // the duid code writes to the runtime folder through `sudo tee`, reads the link address of the
        // interface and keeps a record in redis. off-box that is a temp folder, a sudo that runs its
        // arguments, a fixed address and no record
        this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'firerouter_duid_'));
        fs.mkdirSync(`${this.tmp}/run`);
        fs.mkdirSync(`${this.tmp}/bin`);
        fs.writeFileSync(`${this.tmp}/bin/sudo`, '#!/bin/sh\nexec "$@"\n', {mode: 0o755});
        this.origRuntimeFolder = r.getRuntimeFolder;
        this.origPath = process.env.PATH;
        r.getRuntimeFolder = () => `${this.tmp}/run`;
        process.env.PATH = `${this.tmp}/bin:${this.origPath}`;
        this.plugin = new InterfaceBasePlugin("eth0");
        this.plugin.configure({dhcp6:{}});
        this.plugin.getLinkAddress = async () => "00:15:5d:58:de:4b";
        this.plugin.saveDuidRecord = async () => {};
        // _genDuid returns early, with no value, when the duid on disk already carries the type
        // being asked for, so the first case only generates from an empty file. the name to empty
        // is the per-interface one _getDuid reads
        fs.writeFileSync(`${r.getRuntimeFolder()}/dhcpcd-${this.plugin.name}.duid`, "");
    });

    after(() => {
      r.getRuntimeFolder = this.origRuntimeFolder;
      process.env.PATH = this.origPath;
      fs.rmSync(this.tmp, {recursive: true, force: true});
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
      // required when each case starts, the plugin code requires it at run time too: another suite
      // may have dropped the module from the require cache since this file was loaded
      let DNSPlugin, origRemove, removals;
      beforeEach(() => {
        DNSPlugin = require('../../plugins/dns/dns_plugin.js');
        origRemove = DNSPlugin.removeVPNClientDnsConfs;
        removals = 0;
        DNSPlugin.removeVPNClientDnsConfs = async () => { removals++; return []; };
      });
      afterEach(() => { DNSPlugin.removeVPNClientDnsConfs = origRemove; });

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

describe('Test ipv6 prefix ownership between LANs', function(){
  const pl = require('../../plugins/plugin_loader.js');
  // slot n of the delegated prefix 2001:db8:a:10::/62
  const PD = '2001:db8:a:10::/62';
  const slot = (n) => `2001:db8:a:1${n}::`;
  const live = (dev, n) => `5: ${dev}    inet6 ${slot(n)}1/64 scope global \\       valid_lft forever preferred_lft forever`;
  const deprecated = (dev, n) => `5: ${dev}    inet6 ${slot(n)}1/64 scope global deprecated \\       valid_lft 3000sec preferred_lft 0sec`;
  const kernel = (...lines) => stub.outputFor("ip -6 -o addr show scope global", lines.join("\n"));
  // the live addresses of one LAN, as _getGlobalIPv6Addresses reads them
  const own = (dev, ...lines) => stub.outputFor(`ip -6 -o addr show dev ${dev} scope global -deprecated`, lines.join("\n"));
  const deprecateCmd = (dev, n) => `sudo ip -6 addr add ${slot(n)}1/64 dev ${dev} preferred_lft 0 valid_lft 7200`;
  const origs = {};
  let lans, scheduled, tmp;

  // a LAN that delegates from eth0, or a static one
  const lan = (name, config = {ipv6DelegateFrom: 'eth0'}) => {
    lans[name] = stub.build(StubbedInterfaceBasePlugin, name, Object.assign({enabled: true, meta: {type: "lan"}}, config));
    return lans[name];
  };
  const snapshot = (plugin, liveSlots, deprecatedSlots = [], expiresIn = 1000) => {
    plugin._previousIP6s = liveSlots.map(n => ({addr: `${slot(n)}1/64`, validLft: null}));
    plugin._previousDeprecatedIP6s = deprecatedSlots.map(n => ({addr: `${slot(n)}1/64`, expiresAt: Date.now() / 1000 + expiresIn}));
  };
  const cache = (iface, n, fromIface = 'eth0') => fs.writeFileSync(`${tmp}/${fromIface}/pd_cache/${iface}`, `${slot(n)}/64`);
  const claimsOf = async (plugin) => (await plugin._getPrefixClaims()).map(c => `${c.iface} ${c.prefix} ${c.state} ${c.source}`).sort();

  beforeEach(() => {
    stub.reset();
    lans = {};
    scheduled = 0;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'firerouter_pd_'));
    fs.mkdirSync(`${tmp}/eth0/pd_cache`, {recursive: true});
    for (const [obj, name] of [[pl, 'getPluginInstances'], [pl, 'getPluginInstance'], [pl, 'scheduleReapply'], [r, 'getInterfacePDCacheDirectory'], [r, 'getInterfaceDelegatedPrefixPath']])
      origs[name] = obj[name];
    pl.getPluginInstances = (category) => category === "interface" ? lans : undefined;
    pl.getPluginInstance = (category, name) => category === "interface" ? lans[name] : undefined;
    pl.scheduleReapply = () => { scheduled++; };
    r.getInterfacePDCacheDirectory = (iface) => `${tmp}/${iface}/pd_cache`;
    r.getInterfaceDelegatedPrefixPath = (iface) => `${tmp}/${iface}/delegated_prefix`;
  });

  afterEach(() => {
    pl.getPluginInstances = origs.getPluginInstances;
    pl.getPluginInstance = origs.getPluginInstance;
    pl.scheduleReapply = origs.scheduleReapply;
    r.getInterfacePDCacheDirectory = origs.getInterfacePDCacheDirectory;
    r.getInterfaceDelegatedPrefixPath = origs.getInterfaceDelegatedPrefixPath;
    fs.rmSync(tmp, {recursive: true, force: true});
  });

  describe('claims', () => {
    it('should read the other LANs from the kernel, the snapshots and the pd_cache', async() => {
      const a = lan("br1");
      const b = lan("br2");
      lan("br3", {ipv6: `${slot(3)}1/64`});
      lans.eth0 = stub.build(StubbedInterfaceBasePlugin, "eth0", {enabled: true, dhcp: true});
      // br1 is the caller, eth0 is a WAN and br9 is not an interface plugin
      kernel(live("br1", 0), deprecated("br1", 1), live("eth0", 2), live("br9", 2), live("br2", 1), deprecated("br3", 0));
      snapshot(b, [2], [3]);
      cache("br3", 3);
      cache("br1", 0);
      expect(await claimsOf(a)).to.eql([
        `br2 ${slot(1)}/64 live kernel`,
        `br2 ${slot(2)}/64 live snapshot`,
        `br2 ${slot(3)}/64 deprecated snapshot`,
        `br3 ${slot(0)}/64 deprecated kernel`,
        `br3 ${slot(3)}/64 live cache`,
      ].sort());
    });

    it('should include a LAN that does not delegate any more', async() => {
      const a = lan("br1");
      lan("br2", {ipv6: `${slot(5)}1/64`});
      kernel(deprecated("br2", 0));
      expect(await claimsOf(a)).to.eql([`br2 ${slot(0)}/64 deprecated kernel`]);
    });

    it('should leave out a deprecated snapshot that has expired', async() => {
      const a = lan("br1");
      snapshot(lan("br2"), [], [0], -5);
      expect(await claimsOf(a)).to.eql([]);
    });

    it('should fall back to the snapshots and the cache when the kernel scan fails', async() => {
      const a = lan("br1");
      snapshot(lan("br2"), [1]);
      cache("br3", 2);
      stub.failOn("ip -6 -o addr show scope global");
      expect(await claimsOf(a)).to.eql([`br2 ${slot(1)}/64 live snapshot`, `br3 ${slot(2)}/64 live cache`]);
    });

    it('should let a live claim block everything and a deprecated one only what the matrix says', () => {
      const a = lan("br1");
      const claim = (state, source) => ({state, source});
      for (const use of ["own", "fresh", "guard"])
        expect(a._isClaimBlocking(claim("live", "kernel"), use), `live ${use}`).to.be.true;
      expect(a._isClaimBlocking(claim("deprecated", "kernel"), "own")).to.be.false;
      expect(a._isClaimBlocking(claim("deprecated", "snapshot"), "own")).to.be.false;
      expect(a._isClaimBlocking(claim("deprecated", "kernel"), "fresh")).to.be.true;
      expect(a._isClaimBlocking(claim("deprecated", "snapshot"), "fresh")).to.be.true;
      expect(a._isClaimBlocking(claim("deprecated", "kernel"), "guard")).to.be.true;
      expect(a._isClaimBlocking(claim("deprecated", "snapshot"), "guard")).to.be.false;
    });
  });

  describe('deprecation guard', () => {
    const keep = async (plugin, liveSlots, deprecatedSlots = []) => {
      stub.calls.length = 0;
      snapshot(plugin, liveSlots, deprecatedSlots);
      await plugin._deprecateObsoleteIPv6Prefixes(plugin._previousIP6s, plugin._previousDeprecatedIP6s);
      return stub.matching("preferred_lft 0");
    };

    it('should carry a prefix nobody else holds', async() => {
      const a = lan("br1", {ipv6: `${slot(3)}1/64`});
      lan("br2");
      kernel(live("br2", 1));
      expect(await keep(a, [0])).to.eql([deprecateCmd("br1", 0)]);
    });

    it('should not carry a prefix another LAN holds live, in the kernel, the pd_cache or its snapshot', async() => {
      const a = lan("br1", {ipv6: `${slot(3)}1/64`});
      const b = lan("br2");
      kernel(live("br2", 0));
      expect(await keep(a, [0]), "kernel").to.eql([]);
      kernel();
      cache("br2", 0);
      expect(await keep(a, [0]), "pd_cache").to.eql([]);
      fs.unlinkSync(`${tmp}/eth0/pd_cache/br2`);
      snapshot(b, [0]);
      stub.calls.length = 0;
      await a._deprecateObsoleteIPv6Prefixes([{addr: `${slot(0)}1/64`}], []);
      expect(stub.matching("preferred_lft 0"), "snapshot").to.eql([]);
    });

    it('should not carry a prefix another LAN keeps deprecated in the kernel', async() => {
      const a = lan("br1", {ipv6: `${slot(3)}1/64`});
      lan("br2");
      kernel(deprecated("br2", 0));
      expect(await keep(a, [0])).to.eql([]);
    });

    it('should carry a prefix that only another LAN keeps as a deprecated snapshot', async() => {
      const a = lan("br1", {ipv6: `${slot(3)}1/64`});
      snapshot(lan("br2"), [], [0]);
      stub.calls.length = 0;
      await a._deprecateObsoleteIPv6Prefixes([{addr: `${slot(0)}1/64`}], []);
      expect(stub.matching("preferred_lft 0")).to.eql([deprecateCmd("br1", 0)]);
    });

    it('should resolve two LANs that swapped a prefix, in either apply order', async() => {
      // br1 holds slot 0 live and 1 deprecated, br2 the other way round, both flushed, then both live again
      for (const order of [["br1", "br2"], ["br2", "br1"]]) {
        stub.reset();
        lans = {};
        const a = lan("br1", {ipv6: `${slot(4)}1/64`});
        const b = lan("br2", {ipv6: `${slot(5)}1/64`});
        kernel(live("br1", 0), live("br2", 1));
        own("br1", live("br1", 0));
        own("br2", live("br2", 1));
        snapshot(a, [0], [1]);
        snapshot(b, [1], [0]);
        for (const name of order) {
          const plugin = lans[name];
          await plugin._deprecateObsoleteIPv6Prefixes(plugin._previousIP6s, plugin._previousDeprecatedIP6s);
          plugin.clearIPv6Snapshot();
        }
        expect(stub.matching("preferred_lft 0"), order.join()).to.eql([]);
      }
    });

    it('should keep one deprecated copy of a prefix two LANs held, the first applier', async() => {
      for (const order of [["br1", "br2"], ["br2", "br1"]]) {
        stub.reset();
        lans = {};
        const a = lan("br1", {ipv6: `${slot(4)}1/64`});
        const b = lan("br2", {ipv6: `${slot(5)}1/64`});
        snapshot(a, [], [0]);
        snapshot(b, [], [0]);
        const added = [];
        for (const name of order) {
          const plugin = lans[name];
          stub.calls.length = 0;
          await plugin._deprecateObsoleteIPv6Prefixes(plugin._previousIP6s, plugin._previousDeprecatedIP6s);
          plugin.clearIPv6Snapshot();
          if (stub.matching("preferred_lft 0").length) {
            added.push(name);
            kernel(deprecated(name, 0));   // visible to the next applier
          }
        }
        expect(added, order.join()).to.eql([order[0]]);
      }
    });
  });

  describe('picker', () => {
    const pick = (plugin) => plugin._findSubPrefix('eth0', [PD]);
    const cidr = (n) => `${slot(n)}/64`;

    it('should keep the prefix in its own pd_cache entry', async() => {
      const a = lan("br1");
      cache("br1", 2);
      expect(await pick(a)).to.equal(cidr(2));
    });

    it('should keep a live prefix from its snapshot when the cache and the kernel are empty', async() => {
      const a = lan("br1");
      snapshot(a, [2]);
      a._previousStaticPrefixes = [];
      expect(await pick(a)).to.equal(cidr(2));
    });

    it('should not take a static prefix for the prefix it had delegated', async() => {
      // br1 held a delegated slot 0 and a static address in slot 1, and the kernel still shows the static one
      const a = lan("br1");
      snapshot(a, [1, 0]);
      a._previousStaticPrefixes = [cidr(1)];
      kernel(live("br1", 1));
      expect(await pick(a)).to.equal(cidr(0));
    });

    it('should read the static prefixes from the config that flushIP is about to replace', async() => {
      const a = lan("br1", {ipv6: [`${slot(1)}1/64`]});
      own("br1", live("br1", 1), live("br1", 0));
      await a.flushIP(6);
      // the app moved the interface from the static address to delegation
      a.configure({enabled: true, meta: {type: "lan"}, ipv6DelegateFrom: 'eth0'});
      expect(await pick(a)).to.equal(cidr(0));
    });

    it('should skip an entry of the static ipv6 config that is not an address, instead of throwing in the flush', async() => {
      const a = lan("br1", {ipv6: [null, {}, 5, "garbage", `${slot(1)}1/64`]});
      own("br1", live("br1", 1), live("br1", 0));
      await a.flushIP(6);
      a.configure({enabled: true, meta: {type: "lan"}, ipv6DelegateFrom: 'eth0'});
      expect(await pick(a)).to.equal(cidr(0));
    });

    it('should pick the first slot nobody else claims', async() => {
      const a = lan("br1");
      const b = lan("br2");
      const claimsOnFirst = [
        ["kernel live", () => kernel(live("br2", 0))],
        ["kernel deprecated", () => kernel(deprecated("br2", 0))],
        ["pd_cache", () => cache("br2", 0)],
        ["snapshot live", () => snapshot(b, [0])],
        ["snapshot deprecated", () => snapshot(b, [], [0])],
      ];
      expect(await pick(a), "no claim").to.equal(cidr(0));
      for (const [name, claim] of claimsOnFirst) {
        stub.reset();
        b.clearIPv6Snapshot();
        fs.rmSync(`${tmp}/eth0/pd_cache/br2`, {force: true});
        claim();
        expect(await pick(a), name).to.equal(cidr(1));
      }
    });

    it('should not be kept off its own prefix by another LAN\'s deprecated copy of it', async() => {
      const a = lan("br1");
      const b = lan("br2");
      cache("br1", 0);
      kernel(deprecated("br2", 0));
      expect(await pick(a), "deprecated in the kernel").to.equal(cidr(0));
      kernel();
      snapshot(b, [], [0]);
      expect(await pick(a), "deprecated in a snapshot").to.equal(cidr(0));
    });

    it('should be kept off its own prefix by another LAN that holds it live', async() => {
      const a = lan("br1");
      lan("br2");
      cache("br1", 0);
      kernel(live("br2", 0));
      expect(await pick(a)).to.equal(cidr(1));
    });

    it('should fall back to the cache when the kernel scan fails', async() => {
      const a = lan("br1");
      cache("br2", 0);
      stub.failOn("ip -6 -o addr show scope global");
      expect(await pick(a)).to.equal(cidr(1));
    });

    describe('when no slot is free', () => {
      let timers, cleared, errors;
      const origs = {};
      beforeEach(() => {
        timers = [];
        cleared = [];
        errors = [];
        origs.setTimeout = global.setTimeout;
        origs.clearTimeout = global.clearTimeout;
        origs.random = Math.random;
        global.setTimeout = (fn, ms) => { const timer = {fn, ms, unref() {}}; timers.push(timer); return timer; };
        global.clearTimeout = (timer) => { if (timer) cleared.push(timer); };
        Math.random = () => 0.5;
      });
      afterEach(() => {
        global.setTimeout = origs.setTimeout;
        global.clearTimeout = origs.clearTimeout;
        Math.random = origs.random;
      });
      const exhaust = (plugin, lines) => {
        plugin.log = {error: (m) => errors.push(m), info() {}, warn() {}, debug() {}};
        kernel(...lines);
      };
      const wholePD = [0, 1, 2, 3];

      it('should log one error and retry once the earliest deprecated copy has expired', async() => {
        const a = lan("br1");
        lan("br2");
        exhaust(a, wholePD.map(n => deprecated("br2", n)));
        expect(await pick(a)).to.equal(null);
        // the scan also logs that it ran out of sub prefixes
        const claimed = errors.filter(m => m.includes("claim"));
        expect(claimed).to.have.lengthOf(1);
        expect(claimed[0]).to.contain("br1");
        expect(timers.map(t => t.ms)).to.eql([3000 * 1000 + 2500]);
      });

      it('should retry soon when the claim is a snapshot, which only lasts one apply', async() => {
        const a = lan("br1");
        const b = lan("br2");
        exhaust(a, [deprecated("br2", 0), deprecated("br2", 1), deprecated("br2", 3)]);
        snapshot(b, [2]);
        expect(await pick(a)).to.equal(null);
        expect(timers.map(t => t.ms)).to.eql([10 * 1000 + 2500]);
      });

      it('should wait for the longest claim of a slot, not the shortest', async() => {
        const a = lan("br1");
        const b = lan("br2");
        // slot 0 is a snapshot and a deprecated copy that expires in 3000s, the others are deprecated for 3000s
        exhaust(a, wholePD.map(n => deprecated("br2", n)));
        snapshot(b, [], [0]);
        expect(await pick(a)).to.equal(null);
        expect(timers.map(t => t.ms)).to.eql([3000 * 1000 + 2500]);
      });

      it('should not retry when a live claim holds a slot for good', async() => {
        const a = lan("br1");
        lan("br2");
        exhaust(a, wholePD.map(n => live("br2", n)));
        expect(await pick(a)).to.equal(null);
        expect(errors.filter(m => m.includes("claim"))).to.have.lengthOf(1);
        expect(timers).to.eql([]);
      });

      it('should retry for the one slot that is not held live', async() => {
        const a = lan("br1");
        lan("br2");
        exhaust(a, [live("br2", 0), live("br2", 1), live("br2", 2), deprecated("br2", 3)]);
        expect(await pick(a)).to.equal(null);
        expect(timers.map(t => t.ms)).to.eql([3000 * 1000 + 2500]);
      });

      it('should cap the wait at the longest a deprecated address can live', async() => {
        const a = lan("br1");
        lan("br2");
        const forever = (n) => `5: br2    inet6 ${slot(n)}1/64 scope global deprecated \\       valid_lft 99999sec preferred_lft 0sec`;
        exhaust(a, wholePD.map(forever));
        await pick(a);
        expect(timers.map(t => t.ms)).to.eql([7200 * 1000 + 2500]);
      });

      it('should log nothing and arm nothing when the delegated prefix is empty', async() => {
        const a = lan("br1");
        exhaust(a, []);
        expect(await a._findSubPrefix('eth0', [])).to.equal(null);
        expect(errors.filter(m => m.includes("claim"))).to.eql([]);
        expect(timers).to.eql([]);
      });

      it('should drop the retry at the next apply and at a flush', async() => {
        const a = lan("br1");
        lan("br2");
        exhaust(a, wholePD.map(n => deprecated("br2", n)));
        await pick(a);
        a.configure({enabled: true, meta: {type: "lan"}});
        await a.applyIpv6Settings();
        expect(cleared).to.eql([timers[0]]);
        await pick(a);
        // flush clears routing tables and rules, none of that may reach the machine the test runs on
        const routingFns = ["flushRoutingTable", "removeInterfaceRoutingRules", "removeInterfaceGlobalRoutingRules", "removeInterfaceGlobalLocalRoutingRules"];
        const origRouting = routingFns.map(fn => routing[fn]);
        routingFns.forEach(fn => { routing[fn] = async () => {}; });
        try {
          await a.flush();
        } finally {
          routingFns.forEach((fn, i) => { routing[fn] = origRouting[i]; });
        }
        expect(cleared).to.eql([timers[0], timers[1]]);
      });

      it('should reapply only while the LAN still exists, is enabled and still delegates', async() => {
        const a = lan("br1");
        lan("br2");
        exhaust(a, wholePD.map(n => deprecated("br2", n)));
        await pick(a);
        let stillWanted;
        a.reapplyIpv6Settings = (predicate) => { stillWanted = predicate; };
        timers[0].fn();
        expect(stillWanted()).to.be.ok;
        a.networkConfig.enabled = false;
        expect(stillWanted()).to.not.be.ok;
        a.networkConfig.enabled = true;
        a.networkConfig.ipv6DelegateFrom = null;
        expect(stillWanted()).to.not.be.ok;
        a.networkConfig.ipv6DelegateFrom = 'eth0';
        delete lans.br1;
        expect(stillWanted()).to.not.be.ok;
      });

      it('should do nothing in the held lock when the LAN is no longer wanted', async() => {
        const a = lan("br1");
        let flushed = 0;
        a.flushIP = async () => { flushed++; };
        await a.reapplyIpv6Settings(() => false);
        expect(flushed).to.equal(0);
      });
    });
  });

  describe('apply', () => {
    const wholePD = [0, 1, 2, 3];
    const addrOf = (name) => fs.readFileSync(`${tmp}/eth0/pd_cache/${name}`, 'utf8');

    beforeEach(() => {
      this.origSetValue = sysctl.setValue;
      this.origAddRouteToTable = routing.addRouteToTable;
      sysctl.setValue = async () => {};
      routing.addRouteToTable = async () => {};
      fs.writeFileSync(`${tmp}/eth0/delegated_prefix`, `${PD}\n`);
      lans.eth0 = stub.fakeInterface({name: 'eth0', isLAN: () => false});
    });
    afterEach(() => {
      sysctl.setValue = this.origSetValue;
      routing.addRouteToTable = this.origAddRouteToTable;
    });

    it('should install the delegated /64 with replace, so a deprecated entry of it is live again', async() => {
      const a = lan("br1");
      cache("br1", 2);
      await a.applyIpv6Settings();
      expect(stub.matching("addr replace")).to.eql([`sudo ip -6 addr replace ${slot(2)}1/64 dev br1`]);
      expect(stub.matching("addr add")).to.eql([]);
    });

    it('should keep every LAN on its prefix when a full apply flushes them all first', async() => {
      // the first applier used to take slot 0, whoever held it before
      const names = ["br1", "br2", "br3", "br4"];
      for (const [i, name] of names.entries()) {
        const plugin = lan(name);
        snapshot(plugin, [i]);
        plugin._previousStaticPrefixes = [];
      }
      for (const name of [...names].reverse())
        await lans[name].applyIpv6Settings();
      expect(names.map(addrOf)).to.eql(wholePD.map(n => `${slot(n)}/64`));
    });

    it('should give a LAN a free slot, not the one a former delegating LAN keeps deprecated in its snapshot', async() => {
      // br1 stopped delegating and is flushed with slot 0 deprecated, br2 starts to delegate and applies first
      const former = lan("br1", {ipv6: `${slot(5)}1/64`});
      snapshot(former, [], [0]);
      const next = lan("br2");
      await next.applyIpv6Settings();
      expect(addrOf("br2")).to.equal(`${slot(1)}/64`);
    });

    it('should take its prefix back from a former delegating LAN that kept it deprecated, and remove that copy', async() => {
      const a = lan("br1");
      const b = lan("br2", {ipv6: `${slot(5)}1/64`});
      const marked = [];
      b.changeSubscribers.push({propagateConfigChanged: (type) => marked.push(type)});
      cache("br1", 0);
      kernel(deprecated("br2", 0));
      await a.applyIpv6Settings();
      const cmds = stub.calls.filter(c => c.includes("addr replace") || c.includes("addr del"));
      expect(cmds).to.eql([`sudo ip -6 addr replace ${slot(0)}1/64 dev br1`, `sudo ip -6 addr del ${slot(0)}1/64 dev br2`]);
      expect(marked).to.eql(['ip_only']);
      expect(scheduled).to.equal(1);
    });

    it('should give the same result when applied again', async() => {
      const names = ["br1", "br2"];
      names.forEach((name, i) => { cache(name, i + 1); lan(name); });
      for (let round = 0; round < 3; round++) {
        for (const name of names)
          await lans[name].applyIpv6Settings();
        expect(names.map(addrOf), `round ${round}`).to.eql([`${slot(1)}/64`, `${slot(2)}/64`]);
      }
    });

    it('should recover a cleared pd_cache from the snapshots', async() => {
      const names = ["br1", "br2"];
      names.forEach((name, i) => { const plugin = lan(name); snapshot(plugin, [i + 2]); plugin._previousStaticPrefixes = []; });
      for (const name of names)
        await lans[name].applyIpv6Settings();
      expect(names.map(addrOf)).to.eql([`${slot(2)}/64`, `${slot(3)}/64`]);
    });
  });

  describe('eviction', () => {
    it('should remove the deprecated copies of its prefix from the other LANs and mark what depends on them', async() => {
      const a = lan("br1");
      const b = lan("br2", {ipv6: `${slot(3)}1/64`});
      const marked = [];
      b.changeSubscribers.push({propagateConfigChanged: (type) => marked.push(type)});
      kernel(live("br1", 0), deprecated("br2", 0), live("br2", 3), deprecated("br2", 1));
      await a._evictForeignDeprecatedCopies(`${slot(0)}/64`);
      expect(stub.matching("addr del")).to.eql([`sudo ip -6 addr del ${slot(0)}1/64 dev br2`]);
      expect(marked).to.eql(['ip_only']);
      expect(b.isReapplyNeeded()).to.be.false;
      expect(scheduled).to.equal(1);
    });

    it('should never remove a live address', async() => {
      const a = lan("br1");
      lan("br2");
      kernel(live("br1", 0), live("br2", 0));
      await a._evictForeignDeprecatedCopies(`${slot(0)}/64`);
      expect(stub.matching("addr del")).to.eql([]);
      expect(scheduled).to.equal(0);
    });

    it('should not remove a deprecated snapshot, nothing in the kernel to remove', async() => {
      const a = lan("br1");
      snapshot(lan("br2"), [], [0]);
      await a._evictForeignDeprecatedCopies(`${slot(0)}/64`);
      expect(stub.matching("addr del")).to.eql([]);
      expect(scheduled).to.equal(0);
    });

    it('should mark nothing when the removal fails', async() => {
      const a = lan("br1");
      const b = lan("br2");
      const marked = [];
      b.changeSubscribers.push({propagateConfigChanged: (type) => marked.push(type)});
      kernel(deprecated("br2", 0));
      stub.failOn("addr del");
      await a._evictForeignDeprecatedCopies(`${slot(0)}/64`);
      expect(marked).to.eql([]);
      expect(scheduled).to.equal(0);
    });
  });

  describe('snapshot', () => {
    beforeEach(() => {
      this.origSetValue = sysctl.setValue;
      this.origAddRouteToTable = routing.addRouteToTable;
      sysctl.setValue = async () => {};
      routing.addRouteToTable = async () => {};
    });
    afterEach(() => {
      sysctl.setValue = this.origSetValue;
      routing.addRouteToTable = this.origAddRouteToTable;
    });

    it('should be cleared with both fields when the interface has no ipv6', async() => {
      const a = lan("br1", {});
      snapshot(a, [0], [1]);
      await a.applyIpv6Settings();
      expect(a._previousIP6s).to.equal(null);
      expect(a._previousDeprecatedIP6s).to.equal(null);
    });

    it('should hold only a deprecated address that has not expired', () => {
      const a = lan("br1");
      a._previousIP6s = [{addr: `${slot(0)}1/64`, validLft: null}];
      const now = Date.now() / 1000;
      a._previousDeprecatedIP6s = [
        {addr: `${slot(1)}1/64`, expiresAt: now + 100},
        {addr: `${slot(2)}1/64`, expiresAt: now - 1},
        {addr: `${slot(3)}1/64`, expiresAt: null},
      ];
      const {live, deprecated} = a.getIPv6Snapshot();
      expect(live.map(l => l.addr)).to.eql([`${slot(0)}1/64`]);
      expect(deprecated.map(d => d.addr)).to.eql([`${slot(1)}1/64`, `${slot(3)}1/64`]);
      expect(deprecated[0].validLft).to.be.within(99, 100);
      expect(deprecated[1].validLft).to.equal(null);
    });
  });

  describe('apply lock', () => {
    const instances = () => {
      const cleared = [];
      const map = {br1: {clearIPv6Snapshot: () => cleared.push("br1")}, br2: {clearIPv6Snapshot: () => cleared.push("br2")}};
      pl.getPluginInstances = (category) => category === "interface" ? map : undefined;
      return cleared;
    };

    it('should clear every snapshot when the hold ends, not before', async() => {
      const cleared = instances();
      await pl.acquireApplyLock(async () => { expect(cleared).to.eql([]); });
      expect(cleared).to.eql(["br1", "br2"]);
    });

    it('should clear every snapshot when the held function throws', async() => {
      const cleared = instances();
      await pl.acquireApplyLock(async () => { throw new Error("apply failed"); });
      expect(cleared).to.eql(["br1", "br2"]);
    });

    it('should clear every snapshot after reapplyInstances', async() => {
      const cleared = instances();
      await pl.reapplyInstances("interface", {});
      expect(cleared).to.eql(["br1", "br2"]);
    });
  });
});
