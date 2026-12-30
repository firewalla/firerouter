/*    Copyright 2016-2026 Firewalla Inc.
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

const chai = require('chai');
const expect = chai.expect;

const fs = require('fs');
const os = require('os');
const path = require('path');

const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const PPPoEInterfacePlugin = stub.load(require.resolve('../../plugins/interface/pppoe_intf_plugin.js'));
let log = require('../../util/logger.js')(__filename, 'info');

// createInterface fills etc/ppp.conf.template and pppd reads the result as an options file.
// scripts/firerouter_pppd@.service has no User= of its own, so pppd reads it as root and the
// privileged options in it take effect. pppd reads that file word by word, so both a line break
// and an unescaped quote end a value and let whatever follows be taken as another pppd option.
describe('Test pppoe interface plugin', function(){
  this.timeout(30000);

  const confPath = path.join(os.tmpdir(), `firerouter_test_ppp_${process.pid}.conf`);

  // a directive that would hand pppd an attacker controlled shared object or shell command
  const PRIVILEGED = /^\s*(plugin|pty|init|connect|disconnect|welcome)\b/;

  const generate = async (config) => {
    stub.reset();
    await fs.unlinkAsync(confPath).catch(() => {});
    const plugin = stub.build(PPPoEInterfacePlugin, "ppp0", config);
    plugin._getConfFilePath = () => confPath;
    plugin.subscribeChangeFrom = () => {};
    const created = await plugin.createInterface().catch(() => false);
    const content = await fs.readFileAsync(confPath, {encoding: "utf8"}).catch(() => null);
    return {created, content};
  };

  const injected = (content) => content.split("\n")
    .filter(l => PRIVILEGED.test(l) && !/^plugin rp-pppoe\.so /.test(l));

  before(() => {
    // without the loader there is no lower interface to find, and createInterface writes the file
    // only after it resolves one
    this.origGetPluginInstance = pl.getPluginInstance;
    pl.getPluginInstance = () => ({});
  });

  after(async () => {
    pl.getPluginInstance = this.origGetPluginInstance;
    await fs.unlinkAsync(confPath).catch(() => {});
  });

  it('should not let mru or mtu add a pppd option', async() => {
    for (const mru of ["1492\nplugin /tmp/pwn.so", "1492\npty /tmp/pwn.sh", "Infinity", 2.5, "not-a-number"]) {
      const {created, content} = await generate({enabled: true, intf: "eth0", username: "u", password: "p", mru});
      expect(created, `mru ${JSON.stringify(mru)} should still produce a config`).to.be.true;
      log.debug(`mru ${JSON.stringify(mru)}`, injected(content));
      expect(injected(content), `mru ${JSON.stringify(mru)} added a pppd option`).to.deep.equal([]);
      expect(content).to.contain("mru 1492");
    }
    const {content} = await generate({enabled: true, intf: "eth0", username: "u", password: "p", mtu: "1492\nplugin /tmp/pwn.so"});
    expect(injected(content), 'mtu added a pppd option').to.deep.equal([]);
  });

  it('should keep an mru or mtu a client can already have saved', async() => {
    // the iOS app accepts an mru of 68 to 65535 and an mtu of 1280 to 9000
    // (NSNumber+VlanValidation.m), so a persisted value anywhere in those ranges has to reach the
    // options file unchanged rather than fall back to the default
    for (const mru of [68, 1492, 9000, 65535]) {
      const {content} = await generate({enabled: true, intf: "eth0", username: "u", password: "p", mru});
      expect(content, `mru ${mru} was not preserved`).to.contain(`mru ${mru}\n`);
    }
    for (const mtu of [1280, 1500, 9000]) {
      const {content} = await generate({enabled: true, intf: "eth0", username: "u", password: "p", mtu});
      expect(content, `mtu ${mtu} was not preserved`).to.contain(`mtu ${mtu}\n`);
    }
  });

  it('should refuse a credential or service name holding a line break', async() => {
    for (const field of ["username", "password", "serviceName"]) {
      const config = {enabled: true, intf: "eth0", username: "u", password: "p"};
      config[field] = `value\nplugin /tmp/pwn.so`;
      const {created, content} = await generate(config);
      expect(created, `${field} with a line break should be rejected`).to.be.false;
      expect(content, `no config file should be written for ${field}`).to.be.null;
    }
  });

  it('should not let a quote in a credential end the quoted word', async() => {
    for (const field of ["username", "password", "serviceName"]) {
      const config = {enabled: true, intf: "eth0", username: "u", password: "p"};
      config[field] = `value' plugin /tmp/pwn.so #`;
      const {created, content} = await generate(config);
      expect(created, `${field} should still produce a config`).to.be.true;
      log.debug(field, injected(content));
      expect(injected(content), `${field} added a pppd option`).to.deep.equal([]);
      expect(content, `${field} quote was not escaped`).to.contain("value\\'");
    }
  });

  it('should not let a credential splice the template into the config', async() => {
    // $& $` $' are String.replace substitution patterns, not control characters, so they pass
    // _quotedPPPDWord and would otherwise paste this template back into the value, newlines and all
    const base = await generate({enabled: true, intf: "eth0", username: "u", password: "p"});
    const baseLines = base.content.split("\n").length;
    for (const field of ["username", "password", "serviceName"]) {
      for (const payload of ["v$` plugin /tmp/pwn.so #", "v$' plugin /tmp/pwn.so #", "v$& plugin /tmp/pwn.so #"]) {
        const config = {enabled: true, intf: "eth0", username: "u", password: "p"};
        config[field] = payload;
        const {created, content} = await generate(config);
        expect(created, `${field} ${payload} should still produce a config`).to.be.true;
        log.debug(field, payload, content);
        expect(injected(content), `${field} ${payload} added a pppd option`).to.deep.equal([]);
        // the value stays one word on its own line: serviceName appends a line of its own, and
        // nothing else may change the line count, which a spliced-in copy of the template would
        expect(content.split("\n").length, `${field} ${payload} added lines to the options file`)
          .to.equal(baseLines + (field === "serviceName" ? 1 : 0));
      }
    }
  });

  // The written form on the left of each pair is what pppd's getword() decodes back to the
  // configured value. Confirmed against the real parser on a box with
  //   sudo pppd dryrun /dev/null file <conf>
  // which prints the options it parsed and exits without dialling; see test/CLAUDE.md.
  it('should encode a credential so pppd reads back what was configured', async() => {
    const cases = [
      ["p@ss w0rd!", "p@ss w0rd!"],      // nothing pppd treats as syntax
      ["a\\b", "a\\\\b"],                // unescaped, \b is a backspace
      ["a\\\\b", "a\\\\\\\\b"],          // each backslash stands for itself
      ["trailing\\", "trailing\\\\"],    // unescaped, this eats the closing quote
      ["has'quote", "has\\'quote"],      // \' is a quote that does not close the word
      ["\\x41hex", "\\\\x41hex"],        // unescaped, this arrives as "Ahex"
      ["\\101octal", "\\\\101octal"]
    ];
    for (const [configured, written] of cases) {
      const {created, content} = await generate({enabled: true, intf: "eth0", username: configured, password: "p"});
      expect(created, `${JSON.stringify(configured)} should produce a config`).to.be.true;
      log.debug(JSON.stringify(configured), "->", JSON.stringify(written));
      // the whole line, not a substring of it: anything appended after the closing quote would still
      // satisfy a contains(), and injected() only sees an option that starts a line of its own
      expect(content.split("\n"), `${JSON.stringify(configured)} was not encoded as ${JSON.stringify(written)}`)
        .to.include(`user '${written}'`);
      expect(injected(content), `${JSON.stringify(configured)} added a pppd option`).to.deep.equal([]);
    }
  });

  it('should generate an ordinary pppoe config', async() => {
    const {created, content} = await generate({
      enabled: true, intf: "eth0", username: "user@isp.example", password: "p@ss w0rd!",
      mru: 1400, mtu: "1400", serviceName: "my-service"
    });
    expect(created).to.be.true;
    log.debug("ppp.conf\n", content);
    expect(content).to.contain("user 'user@isp.example'");
    expect(content).to.contain("password 'p@ss w0rd!'");
    expect(content).to.contain("plugin rp-pppoe.so eth0");
    expect(content).to.contain("mru 1400");
    expect(content).to.contain("mtu 1400");
    expect(content).to.contain("linkname ppp0");
    expect(content).to.contain("rp_pppoe_service 'my-service'");
    expect(injected(content)).to.deep.equal([]);
  });
});

// A same-prefix rebind publishes no pd_change, so flushIP removes dhcpcd's lease file to force a
// fresh BOUND6. It has to find the file for the dhcpcd build in use.
describe('Test pppoe interface dhcpcd lease6 removal', function(){
  this.timeout(30000);

  const lease6 = async (version) => {
    stub.reset();
    // the awk in the command is not run by the stub, so reply with what it would print
    stub.outputFor("--version", `${version}\n`);
    const plugin = stub.build(PPPoEInterfacePlugin, "pppoe0", {enabled: true, intf: "eth0"});
    return plugin._getDHCPCDLease6Filename();
  };

  it('should find the lease6 file of each dhcpcd version', async() => {
    expect(await lease6("6.11.5")).to.equal("/var/lib/dhcpcd5/dhcpcd-pppoe0.lease6");
    expect(await lease6("7.1.0")).to.equal("/var/lib/dhcpcd/pppoe0.lease6");
    expect(await lease6("9.5.2")).to.equal("/var/lib/dhcpcd/pppoe0.lease6");
  });

  it('should not guess a path when the dhcpcd version is unknown', async() => {
    stub.reset();
    const plugin = stub.build(PPPoEInterfacePlugin, "pppoe0", {enabled: true, intf: "eth0"});
    expect(await plugin._getDHCPCDLease6Filename()).to.be.null;
  });

  it('should remove the lease6 file when the pppoe interface is flushed on dhcpcd 9', async() => {
    stub.reset();
    stub.outputFor("--version", "9.5.2\n");
    const plugin = stub.build(PPPoEInterfacePlugin, "pppoe0", {enabled: true, intf: "eth0"});
    plugin._getConfFilePath = () => path.join(os.tmpdir(), `firerouter_test_ppp_flush_${process.pid}.conf`);
    await plugin.flushIP();
    expect(stub.matching("rm -f /var/lib/dhcpcd/pppoe0.lease6")).to.have.lengthOf(1);
  });
});

// A redial that keeps the delegated prefix publishes no pd_change, so pppoe.ipv6_up is what gives a
// LAN left without its sub prefix address another delegation.
describe('Test lan sub prefix after pppoe ipv6 up', function(){
  this.timeout(30000);

  const r = require('../../util/firerouter.js');
  const event = require('../../core/event.js');
  const Base = stub.load(require.resolve('../../plugins/interface/intf_base_plugin.js'));

  let dir, orig, reapplied;

  before(() => {
    orig = {
      pdFile: r.getInterfaceDelegatedPrefixPath, pdCache: r.getInterfacePDCacheDirectory,
      schedule: pl.scheduleReapply, publish: pl.publishIfaceChangeApplied
    };
    r.getInterfaceDelegatedPrefixPath = () => `${dir}/delegated_prefix`;
    r.getInterfacePDCacheDirectory = () => `${dir}/pd_cache`;
    pl.scheduleReapply = () => {};
    pl.publishIfaceChangeApplied = async () => {};
  });

  after(() => {
    r.getInterfaceDelegatedPrefixPath = orig.pdFile;
    r.getInterfacePDCacheDirectory = orig.pdCache;
    pl.scheduleReapply = orig.schedule;
    pl.publishIfaceChangeApplied = orig.publish;
  });

  beforeEach(() => {
    stub.reset();
    reapplied = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firerouter_test_pd_'));
    fs.mkdirSync(`${dir}/pd_cache`);
    fs.writeFileSync(`${dir}/delegated_prefix`, "2001:db8:848::/60\n");
  });

  afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

  const cache = (lan, prefix) => fs.writeFileSync(`${dir}/pd_cache/${lan}`, prefix);
  const address = (addr) => stub.outputFor("addr show dev br0 scope global",
    `5: br0    inet6 ${addr} scope global \\       valid_lft forever preferred_lft forever\n`);

  const deliver = async (types, from = "pppoe0") => {
    const lan = stub.build(Base, "br0", {enabled: true, ipv6DelegateFrom: "pppoe0"});
    lan.flushIP = async () => {};
    lan.applyIpv6Settings = async () => { reapplied++; address("2001:db8:848::1/64"); };
    lan.changeRoutingTables = async () => {};
    for (const type of types)
      lan.onEvent(event.buildEvent(type, {intf: from}));
    await pl.acquireApplyLock(async () => {}); // the lock is fifo, the re-applies are done
    return reapplied;
  };

  it('should re-apply a lan that holds no sub prefix', async() => {
    expect(await deliver([event.EVENT_PPPOE_IPV6_UP])).to.equal(1);
  });

  it('should re-apply a lan whose cached sub prefix has no address on the interface', async() => {
    cache("br0", "2001:db8:848::/64");
    address("fd00::1/64");
    expect(await deliver([event.EVENT_PPPOE_IPV6_UP])).to.equal(1);
  });

  it('should leave a lan that has its sub prefix address alone', async() => {
    cache("br0", "2001:db8:848::/64");
    address("2001:db8:848::1/64");
    expect(await deliver([event.EVENT_PPPOE_IPV6_UP])).to.equal(0);
  });

  it('should still re-apply that lan on pd_change', async() => {
    cache("br0", "2001:db8:848::/64");
    address("2001:db8:848::1/64");
    expect(await deliver([event.EVENT_PD_CHANGE])).to.equal(1);
  });

  it('should ignore another delegating interface', async() => {
    expect(await deliver([event.EVENT_PPPOE_IPV6_UP], "pppoe1")).to.equal(0);
  });

  it('should not re-apply a lan when no sub prefix is free for it', async() => {
    fs.writeFileSync(`${dir}/delegated_prefix`, "2001:db8:848::/64\n");
    cache("br1", "2001:db8:848::/64");
    expect(await deliver([event.EVENT_PPPOE_IPV6_UP])).to.equal(0);
  });

  it('should re-apply once for two queued events', async() => {
    expect(await deliver([event.EVENT_PPPOE_IPV6_UP, event.EVENT_PPPOE_IPV6_UP])).to.equal(1);
  });
});

// preparePlugin replaces the in-tree pppoe.ko with the platform's own build, so a PPPoE WAN does
// not forward UDP with broken checksums. A box keeps its WAN across an ordinary firerouter
// restart, so the module may only be touched on the upgrade that actually changes it.
describe('Test pppoe kernel module install', function(){
  this.timeout(30000);

  const r = require('../../util/firerouter.js');
  const Platform = stub.load(require.resolve('../../platform/Platform.js'));
  const KERNEL = "6.6.104";
  const SRC = `${r.getFireRouterHome()}/platform/orange/files/kernel_modules/${KERNEL}/pppoe.ko`;
  const DST = `/lib/modules/${KERNEL}/kernel/drivers/net/ppp/pppoe.ko`;
  const UNIT = "firerouter_pppd@pppoe0.service";
  const OTHER_ID = "0".repeat(40);

  // the build-id the kernel would report for a box running the module this platform ships, read
  // out of the real .ko by the code under test
  let shippedId;
  before(async() => {
    shippedId = await new Platform()._gnuBuildId(SRC);
  });

  // loaded: what /sys/module/pppoe says the kernel is running - a build-id, null when the module
  // cannot be identified, or "none" for a boot where pppd has yet to load it.
  // onDisk: what sits at DST, which modprobe is the one that loads - "shipped" for the module this
  // platform ships, i.e. an install that went through. DST is not a real file on a developer
  // machine, so the read of it is stood in for here.
  const platformWith = (loaded, onDisk = "shipped") => {
    const platform = new Platform();
    platform.getName = () => "orange";
    platform._isPPPoEKernelModuleLoaded = async () => loaded !== "none";
    platform._loadedPPPoEBuildId = async () => (loaded === "none" ? null : loaded);
    const realGnuBuildId = platform._gnuBuildId.bind(platform);
    platform._gnuBuildId = async (path) =>
      path === DST ? (onDisk === "shipped" ? shippedId : onDisk) : realGnuBuildId(path);
    return platform;
  };

  const arrange = () => {
    stub.reset();
    const hash = fs.readFileSync(`${SRC}.sha256`, "utf8").trim();
    stub.outputFor("uname -r", `${KERNEL}\n`);
    // sha256sum is asked for the source alone, then for source and destination together
    stub.outputFor("sha256sum", (cmd) =>
      cmd.trim().split(/\s+/).slice(1).map(f => `${hash}  ${f}`).join("\n") + "\n");
  };

  const moduleCalls = () => stub.calls.filter(c =>
    /cp -f|depmod|rmmod|modprobe|systemctl (stop|start) firerouter_pppd/.test(c));

  after(() => {
    // the stub is baked into the module's captured execFile, drop it so other suites get the real one
    delete require.cache[require.resolve('../../platform/Platform.js')];
  });

  it('should read the build-id out of the shipped module', () => {
    expect(shippedId).to.match(/^[0-9a-f]{40}$/);
  });

  it('should touch nothing when the module on disk is already the shipped one', async() => {
    arrange();
    // cmp resolving is cmp(1) reporting the two files identical
    await platformWith(shippedId).installPPPoEKernelModule();
    expect(moduleCalls()).to.be.empty;
  });

  it('should install the module without touching the running one or any pppd', async() => {
    arrange();
    stub.failOn("cmp -s");
    // the whole point of #11887: installing the file redials nothing. Swapping the loaded module
    // here would take a PPPoE WAN down in a window where only a later, separate apply - which the
    // caller may never reach - puts its routes back
    await platformWith(OTHER_ID).installPPPoEKernelModule();
    expect(moduleCalls()).to.deep.equal([
      `sudo cp -f ${SRC} ${DST}`,
      "sudo depmod -a",
    ]);
  });

  it('should not install a module that fails its integrity check', async() => {
    arrange();
    stub.failOn("cmp -s");
    stub.failOn("sha256sum");
    await platformWith(OTHER_ID).installPPPoEKernelModule();
    expect(stub.matching(`cp -f ${SRC}`)).to.be.empty;
    expect(stub.matching("depmod")).to.be.empty;
  });

  it('should check a newly installed module loads, on a boot, and leave it unloaded for pppd', async() => {
    arrange();
    stub.failOn("cmp -s");
    await platformWith("none").installPPPoEKernelModule();
    expect(moduleCalls()).to.deep.equal([
      `sudo cp -f ${SRC} ${DST}`,
      "sudo depmod -a",
      "sudo modprobe pppoe",
      "sudo rmmod pppoe",
    ]);
    // nothing is running yet, so no WAN is interrupted
    expect(stub.matching("systemctl")).to.be.empty;
  });

  it('should put the image module back on a boot when the new one will not load', async() => {
    arrange();
    stub.failOn("cmp -s");
    stub.failOn("modprobe pppoe");
    // without this the box would come up on a module pppd cannot load, and the next boot would
    // install the same one again
    await platformWith("none").installPPPoEKernelModule();
    expect(moduleCalls()).to.deep.equal([
      `sudo cp -f ${SRC} ${DST}`,
      "sudo depmod -a",
      "sudo modprobe pppoe",
      `sudo cp -f /media/root-ro${DST} ${DST}`,
      "sudo depmod -a",
    ]);
  });

  it('should touch nothing on a boot when the module was already installed', async() => {
    arrange();
    await platformWith("none").installPPPoEKernelModule();
    expect(moduleCalls()).to.be.empty;
  });

  it('should install the module before the rest of preparePlugin', async() => {
    stub.reset();
    const loader = require('../../platform/PlatformLoader.js');
    const callsBeforeInstall = [];
    const orig = loader.platform;
    // the plugin resolves the platform when it is required, so hand it the fake before loading it
    loader.platform = {installPPPoEKernelModule: async () => callsBeforeInstall.push(stub.calls.length)};
    const resolved = require.resolve('../../plugins/interface/pppoe_intf_plugin.js');
    try {
      await stub.load(resolved).preparePlugin();
    } finally {
      loader.platform = orig;
      delete require.cache[resolved];
    }
    // the file is in place first, so a boot cannot start pppd on the old one
    expect(callsBeforeInstall).to.deep.equal([0]);
    expect(stub.matching("ip-up.d")).to.not.be.empty;
  });

  describe('reloading it from the interface apply', function(){

    it('should do nothing when the kernel already runs the shipped module', async() => {
      arrange();
      await platformWith(shippedId).reloadPPPoEKernelModuleIfIdle();
      expect(moduleCalls()).to.be.empty;
    });

    it('should swap the module without stopping or starting any pppd', async() => {
      arrange();
      // the flush has already stopped this interface's pppd and the apply restarts it right after,
      // so the module is swapped inside a redial that was going to happen either way
      await platformWith(OTHER_ID).reloadPPPoEKernelModuleIfIdle();
      expect(moduleCalls()).to.deep.equal([
        "sudo rmmod pppoe",
        "sudo modprobe pppoe",
      ]);
      expect(stub.matching("systemctl")).to.be.empty;
    });

    it('should keep trying to unload while the session is still being torn down', async() => {
      arrange();
      // the stopped pppd has not released the module yet on the first attempt
      stub.failOn("rmmod pppoe", 2);
      await platformWith(OTHER_ID).reloadPPPoEKernelModuleIfIdle();
      // the upgrade this runs in is the one that has to end with the fixed module loaded, so a
      // module that is busy for a moment must not cost the whole swap
      expect(stub.matching("rmmod pppoe")).to.have.lengthOf(3);
      expect(stub.matching("modprobe pppoe")).to.have.lengthOf(1);
      expect(stub.matching("systemctl")).to.be.empty;
    });

    it('should check the module once and not again on every later apply', async() => {
      arrange();
      const platform = platformWith(OTHER_ID);
      await platform.reloadPPPoEKernelModuleIfIdle();
      expect(moduleCalls()).to.have.lengthOf(2);  // rmmod, modprobe
      const after = stub.calls.length;
      // a config change applies the interface again, and nothing can have changed the module
      // since: installPPPoEKernelModule() runs once per process
      await platform.reloadPPPoEKernelModuleIfIdle();
      await platform.reloadPPPoEKernelModuleIfIdle();
      expect(stub.calls.length, "a later apply still ran commands").to.equal(after);
    });

    it('should keep checking while a session still holds the module', async() => {
      arrange();
      const platform = platformWith(OTHER_ID);
      stub.failOn("rmmod pppoe");
      await platform.reloadPPPoEKernelModuleIfIdle();
      stub.reset();
      arrange();
      // the swap never happened, so it is the one outcome that has to be retried
      await platform.reloadPPPoEKernelModuleIfIdle();
      expect(stub.matching("rmmod pppoe")).to.not.be.empty;
    });

    it('should leave a module another PPPoE session still holds alone', async() => {
      arrange();
      stub.failOn("rmmod pppoe");
      await platformWith(OTHER_ID).reloadPPPoEKernelModuleIfIdle();
      // taking that WAN down here would leave it without the routes only its own apply restores,
      // so the swap waits for an apply that covers it, or for the next boot
      expect(stub.matching("rmmod pppoe")).to.have.lengthOf(5);
      expect(stub.matching("modprobe")).to.be.empty;
      expect(stub.matching(`cp -f /media/root-ro${DST}`)).to.be.empty;
      expect(stub.matching("systemctl")).to.be.empty;
    });

    it('should not swap for a module the install never put on disk', async() => {
      arrange();
      // the integrity check rejected the shipped file, so DST still holds the module the kernel is
      // already running: reloading would unload a working module to load the same one back
      await platformWith(OTHER_ID, OTHER_ID).reloadPPPoEKernelModuleIfIdle();
      expect(moduleCalls()).to.be.empty;
    });

    it('should leave the loaded module alone when it cannot be identified', async() => {
      arrange();
      await platformWith(null).reloadPPPoEKernelModuleIfIdle();
      expect(moduleCalls()).to.be.empty;
    });

    it('should leave the module to pppd when nothing is loaded', async() => {
      arrange();
      const platform = platformWith("none");
      // reading an id here would be reading it off a module that is not there: the two ids would
      // come back unequal-and-unreadable and the boot path would log a failure to identify a
      // module nobody has loaded yet
      let idsRead = 0;
      const gnuBuildId = platform._gnuBuildId.bind(platform);
      platform._gnuBuildId = (...args) => { idsRead++; return gnuBuildId(...args); };
      await platform.reloadPPPoEKernelModuleIfIdle();
      expect(moduleCalls()).to.be.empty;
      expect(idsRead).to.equal(0);
    });

    it('should put the image module back when the shipped one will not load', async() => {
      arrange();
      // only the load of the shipped module fails, so the fallback has to be seen loading the image's
      stub.failOn("modprobe pppoe", 1);
      await platformWith(OTHER_ID).reloadPPPoEKernelModuleIfIdle();
      expect(moduleCalls()).to.deep.equal([
        "sudo rmmod pppoe",
        "sudo modprobe pppoe",
        `sudo cp -f /media/root-ro${DST} ${DST}`,
        "sudo depmod -a",
        "sudo modprobe pppoe",
      ]);
    });

    it('should reload the module before the apply restarts pppd', async() => {
      stub.reset();
      const loader = require('../../platform/PlatformLoader.js');
      const orig = loader.platform;
      // how many commands had already been issued when the reload was asked for
      const callsAtReload = [];
      loader.platform = {reloadPPPoEKernelModuleIfIdle: async () => callsAtReload.push(stub.calls.length)};
      const resolved = require.resolve('../../plugins/interface/pppoe_intf_plugin.js');
      try {
        const Plugin = stub.load(resolved);
        const plugin = stub.build(Plugin, "pppoe0", {enabled: true});
        await plugin.interfaceUpDown();
      } finally {
        loader.platform = orig;
        delete require.cache[resolved];
      }
      // the other way round would start pppd on the old module and need a second redial
      expect(callsAtReload).to.deep.equal([0]);
      expect(stub.matching("systemctl restart firerouter_pppd@pppoe0")).to.have.lengthOf(1);
    });

    it('should not reload for an interface the config has disabled', async() => {
      stub.reset();
      const loader = require('../../platform/PlatformLoader.js');
      const orig = loader.platform;
      let reloads = 0;
      loader.platform = {reloadPPPoEKernelModuleIfIdle: async () => reloads++};
      const resolved = require.resolve('../../plugins/interface/pppoe_intf_plugin.js');
      try {
        const Plugin = stub.load(resolved);
        await stub.build(Plugin, "pppoe0", {enabled: false}).interfaceUpDown();
      } finally {
        loader.platform = orig;
        delete require.cache[resolved];
      }
      expect(reloads).to.equal(0);
    });
  });
});
