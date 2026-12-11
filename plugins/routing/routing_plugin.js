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

'use strict';

const Plugin = require('../plugin.js');

const pl = require('../plugin_loader.js');
const routing = require('../../util/routing.js');
const event = require('../../core/event.js');
const Message = require('../../core/Message.js');
const {Address4, Address6} = require('ip-address');
const AsyncLock = require('async-lock');
const LOCK_APPLY_ACTIVE_WAN = "LOCK_APPLY_ACTIVE_WAN";
const LOCK_SHARED = "LOCK_SHARED";
const lock = new AsyncLock();
const _ = require('lodash');
const pclient = require('../../util/redis_manager.js').getPublishClient();
const wrapIptables = require('../../util/util.js').wrapIptables;
const { exec, execFile } = require('child-process-promise');
const PlatformLoader = require('../../platform/PlatformLoader.js');
const platform = PlatformLoader.getPlatform();
const WireguardInterfacePlugin = require('../interface/wireguard_intf_plugin.js');
const InterfaceBasePlugin = require('../interface/intf_base_plugin.js');

class RoutingPlugin extends Plugin {

  static async preparePlugin() {
    // ensure ip forward is enabled
    await execFile("sudo", ["sysctl", "-w", "net.ipv4.ip_forward=1"]).catch((err) => {});
    await execFile("sudo", ["sysctl", "-w", "net.ipv6.conf.all.forwarding=1"]).catch((err) => {});
  }
   
  async flush(af = null) {
    if (!this.networkConfig) {
      this.log.error(`Network config for ${this.name} is not set`);
      return;
    }
    await lock.acquire(LOCK_SHARED, async () => {
      this._wanStatus = this._wanStatus || {};
      await this._flushOutputSNATRules(af);

      switch (this.name) {
        case "global": {
          await routing.flushRoutingTable(routing.RT_GLOBAL_LOCAL, af);
          await routing.flushRoutingTable(routing.RT_GLOBAL_DEFAULT, af);
          await routing.flushRoutingTable(routing.RT_STATIC, af);
          // remove all default route in main table
          let routeRemoved = false;
          if (!af || af == 4) {
            do {
              await routing.removeRouteFromTable("default", null, null, routing.RT_MAIN).then(() => {
                routeRemoved = true;
              }).catch((err) => {
                routeRemoved = false;
              });
            } while (routeRemoved);
          }

          if (!af || af == 6) {
            do {
              await routing.removeRouteFromTable("default", null, null, routing.RT_MAIN, 6).then(() => {
                routeRemoved = true;
              }).catch((err) => {
                routeRemoved = false;
              });
            } while (routeRemoved);
          }
          if (!af || af == 4)
            await this._removeCachedDnsRoutes(4);
          if (!af || af == 6)
            await this._removeCachedDnsRoutes(6);
          break;
        }
        default: {
          for (let type of Object.keys(this.networkConfig)) {
            const settings = this.networkConfig[type];
            switch (type) {
              case "default": {
                const viaIntf = settings.viaIntf;
                let iface = this.name;
                if (iface.includes(":")) {
                  // virtual interface, need to strip suffix
                  iface = this.name.substr(0, this.name.indexOf(":"));
                }
                // remove local and default routing table rule for the interface
                if (!af || af == 4) {
                  await routing.removePolicyRoutingRule("all", iface, `${viaIntf}_local`, 2001).catch((err) => {});
                  await routing.removePolicyRoutingRule("all", iface, `${viaIntf}_default`, 7001).catch((err) => {});
                }
                if (!af || af == 6) {
                  await routing.removePolicyRoutingRule("all", iface, `${viaIntf}_local`, 2001, null, 6).catch((err) => {});
                  await routing.removePolicyRoutingRule("all", iface, `${viaIntf}_default`, 7001, null, 6).catch((err) => {});
                }
                break;
              }
              default: {
                this.log.error(`Unsupported routing type for ${this.name}: ${type}`);
              }
            }
          }
        }
      }
    });
  }

  async _flushOutputSNATRules(af = null) {
    if (!af || af == 4)
      await exec(wrapIptables(`sudo iptables -w -t nat -F FR_OUTPUT_SNAT`)).catch((err) => {});
    if (!af || af == 6)
      await exec(wrapIptables(`sudo ip6tables -w -t nat -F FR_OUTPUT_SNAT`)).catch((err) => {});
  }

  async _refreshOutputSNATRules(af = null) {
    await this._flushOutputSNATRules(af);
    if (af && af != 4)
      return;
    for (const srcIntf of Object.keys(this._wanStatus)) {
      const srcIntfPlugin = this._wanStatus[srcIntf].plugin;
      // only the addresses, a full state() forks a few dozen commands per WAN
      const ip4s = await srcIntfPlugin.getIPv4Addresses();
      if (ip4s) {
        for (const ip4 of ip4s) {
          const ip4Addr = ip4.split('/')[0];
          for (const dstIntf of Object.keys(this._wanStatus)) {
            if (dstIntf !== srcIntf) {
              await exec(wrapIptables(`sudo iptables -t nat -A FR_OUTPUT_SNAT -s ${ip4Addr} -o ${dstIntf} -j MASQUERADE`)).catch((err) => {
                this.log.error(`Failed to add output SNAT rule from ${ip4Addr} to ${dstIntf}`, err.message);
              });
            }
          }
        }
      }
    }
  }

  meterApplyActiveGlobalDefaultRouting() {
    const now = new Date();

    if(this.lastApplyTimestamp) {
      const diff = Math.floor(now / 1000 - this.lastApplyTimestamp / 1000);
      this.log.info(`applying active global default routing, ${diff} seconds since last time apply`);
    } else {
      this.log.info(`applying active global default routing, first time since firerouter starting up`);
    }

    this.lastApplyTimestamp = now;
  }

  // should be protected by a lock when invoke
  async _removeDeviceRouting(intfPlugins, tableName, af = null) {
    // remove dead wan device from route table
    if (!intfPlugins) {
      return;
    }
    for (const intf of intfPlugins) {
      // ignore gateway arg
      if (!af || af == 4) {
        await routing.removeDeviceRouteRule(intf.name, tableName).then(() => {
        }).catch((err) => {
          this.log.warn(err.message);
        });
      }
      if (!af || af == 6) {
        await routing.removeDeviceRouteRule(intf.name, tableName, 6).then(() => {
        }).catch((err) => {
          this.log.warn(err.message);
        });
      }
    }
  }

  async _removeDeviceDnsRouting(intfPlugins, af = null) {
    if (!intfPlugins) {
      return;
    }

    for (const intf of intfPlugins) {
      if (this._dnsRoutes && _.isArray(this._dnsRoutes[intf.name])) {
        let applied = [];
        for (const dnsRoute of this._dnsRoutes[intf.name]) {
          if (!af || (af && dnsRoute.af == af)) {
            applied.push(dnsRoute);
            await routing.removeRouteFromTable(dnsRoute.dest, dnsRoute.gw, dnsRoute.viaIntf, dnsRoute.tableName ? dnsRoute.tableName: routing.RT_MAIN, dnsRoute.af).catch((err) => {
              this.log.warn(`fail to remove dns route from table ${dnsRoute.tableName || routing.RT_MAIN}, err:`, err.message)
            })
          }
        }
        if (!af) {
          delete this._dnsRoutes[intf.name];
        } else {
          this._dnsRoutes[intf.name] = this._dnsRoutes[intf.name].filter(i => !applied.includes(i));
        }
      }
    }
  }

  async _removeDeviceDefaultRouting(intfPlugins, tableName, af = null) {
    if (!intfPlugins) {
      return;
    }
    for (const intf of intfPlugins) {
      if (!af || af == 4) {
        await routing.removeRouteFromTable("default", null, intf.name, tableName).catch((err) => {
            this.log.warn(`fail to remove route -4 default dev ${intf.name} table ${tableName}, err:`, err.message);
        });
      }
      if (!af || af == 6) {
        await routing.removeRouteFromTable("default", null, intf.name, tableName, 6).catch((err) => {
          this.log.warn(`fail to remove route -6 default dev ${intf.name} table ${tableName}, err:`, err.message);
        });
      }
    }
  }

  _updateDnsRouteCache(dnsIP, gw, viaIntf, metric, tableName=routing.RT_MAIN, af=4) {
    if (!this._dnsRoutes){
      this._dnsRoutes = {}
    }
    if (!this._dnsRoutes[viaIntf]) {
      this._dnsRoutes[viaIntf] = [];
    }
    for (const dns of this._dnsRoutes[viaIntf]) {
      if (dns.dest == dnsIP && dns.gw == gw && dns.viaIntf == viaIntf && dns.metric == metric && dns.tableName == tableName && dns.af == af) {
        // ensure no duplicates
        return;
      }
    }
    this._dnsRoutes[viaIntf].push({dest: dnsIP, gw: gw, viaIntf: viaIntf, metric: metric, tableName: tableName, af:af});
  }


  async refreshGlobalIntfRoutes(intf, af = null) {
    await lock.acquire(LOCK_SHARED, async () => {
      // update global routes
      const intfPlugin = this._wanStatus[intf] && this._wanStatus[intf].plugin;
      if (!intfPlugin) {
        return
      }
      const state = await intfPlugin.state();
      const metric = this._wanStatus[intf].seq + 1 + (this._wanStatus[intf].ready && !this._keptBehind(this._wanStatus[intf]) ? 0 : 100);
      const type = this.networkConfig.default.type || "single";
      const active = this._wanStatus[intf].active;

      if ( !af || af == 4 ) {
        if (state && state.ip4s) {
          await routing.removeDeviceRouteRule(intf, routing.RT_GLOBAL_LOCAL, 4).catch((err) => {this.log.warn(err.message)});
          await routing.removeDeviceRouteRule(intf, routing.RT_GLOBAL_DEFAULT, 4).catch((err) => {this.log.warn(err.message)});
          for (const ip4 of state.ip4s) {
            const addr = new Address4(ip4);
            const networkAddr = addr.startAddress();
            const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
            await routing.addRouteToTable(cidr, null, intf, routing.RT_GLOBAL_LOCAL, metric, 4).catch((err) => {
              this.log.warn(`fail to add route ${cidr} dev ${intf} table ${routing.RT_GLOBAL_LOCAL}, err:`, err.message)});
            await routing.addRouteToTable(cidr, null, intf, routing.RT_GLOBAL_DEFAULT, metric, 4).catch((err) => {
              this.log.warn(`fail to add route ${cidr} dev ${intf} table ${routing.RT_GLOBAL_DEFAULT}, err:`, err.message)});
          }
        }
      }

      if ( (!af || af == 6 ) && (active === true || type !== 'primary_standby')) {
        if (state && state.ip6) {
          await routing.removeDeviceRouteRule(intf, routing.RT_GLOBAL_LOCAL, 6).catch((err) => {this.log.warn(err.message)});
          await routing.removeDeviceRouteRule(intf, routing.RT_GLOBAL_DEFAULT, 6).catch((err) => {this.log.warn(err.message)});
          for (const ip6 of state.ip6) {
            const addr = new Address6(ip6);
            const networkAddr = addr.startAddress();
            const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
            await routing.addRouteToTable(cidr, null, intf, routing.RT_GLOBAL_LOCAL, metric, 6).catch((err) => {
              this.log.warn(`fail to add route -6 ${cidr} dev ${intf} table ${routing.RT_GLOBAL_LOCAL}, err:`, err.message)});
            await routing.addRouteToTable(cidr, null, intf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => {
              this.log.warn(`fail to add route -6 ${cidr} dev ${intf} table ${routing.RT_GLOBAL_DEFAULT}, err:`, err.message)});
          }
        }
      }

      // update default routes
      if ( !af || af == 4 ) {
        const gw = await routing.getInterfaceGWIP(intf, 4);
        if (gw) {
          await this.upsertRouteToTable("default", gw, intf, routing.RT_GLOBAL_DEFAULT, metric, 4).catch((err) => { this.log.warn('fail to upsert route', err.message)});
          await this.upsertRouteToTable("default", gw, intf, routing.RT_MAIN, metric, 4).catch((err) => { this.log.warn('fail to upsert route', err.message)});

          // remove routes in table main except for default
          const mainRules = await routing.searchRouteRules(null, null, intf, 'main');
          if (_.isArray(mainRules) && mainRules.length > 0) {
            for (const rule of mainRules) {
              if (rule.includes('default') || !rule.includes('via')) { // skip default
                continue
              }
              const cmd = `sudo ip -${af} route del ${rule} dev ${intf} table main`;
              this.log.debug(`[routing] remove route from table main: ${cmd}`);
              await exec(cmd).catch((err) => { this.log.warn(`fail to delete route ${cmd}`, err.message) });
            }
          }

          const dns = await intfPlugin.getDns4Nameservers();
          if (_.isArray(dns) && dns.length > 0) {
            for (const dnsIP of dns) {
              if (dnsIP === gw) continue;
              await routing.addRouteToTable(dnsIP, gw, intf, routing.RT_GLOBAL_DEFAULT, metric, 4).catch((err) => {
                this.log.warn(`fail to add route -4 ${dnsIP} via ${gw} dev ${intf} table ${routing.RT_GLOBAL_DEFAULT}, err:`, err.message)});
              await routing.addRouteToTable(dnsIP, gw, intf, routing.RT_MAIN, metric, 4).then(() => {
                this._updateDnsRouteCache(dnsIP, gw, intf, metric, routing.RT_MAIN);
              }).catch((err) => {
                this.log.warn(`fail to add route -4 ${dnsIP} via ${gw} dev ${intf} table main, err:`, err.message)});
            }
          }
        }
      }

      if ( (!af || af == 6 ) && (active === true || type !== 'primary_standby')) {
        const gw6 = await routing.getInterfaceGWIP(intf, 6);
        if (gw6) {
          await this.upsertRouteToTable("default", gw6, intf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => { this.log.warn('fail to upsert route', err)});
          await this.upsertRouteToTable("default", gw6, intf, routing.RT_MAIN, metric, 6).catch((err) => { this.log.warn('fail to upsert route', err)});

          const dns6 = await intfPlugin.getRoutableDns6Nameservers();
          if (_.isArray(dns6) && dns6.length > 0) {
            for (const dns6IP of dns6) {
              if (dns6IP === gw6) continue;
              await routing.addRouteToTable(dns6IP, gw6, intf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => {
                this.log.warn(`fail to add route -6 ${dns6IP} via ${gw6} dev ${intf} table ${routing.RT_GLOBAL_DEFAULT}, err:`, err.message)});
              await routing.addRouteToTable(dns6IP, gw6, intf, routing.RT_MAIN, metric, 6).then(() => {
                this._updateDnsRouteCache(dns6IP, gw6, intf, metric, routing.RT_MAIN, 6);
              }).catch((err) => {
                this.log.warn(`fail to add route -6 ${dns6IP} via ${gw6} dev ${intf} table main, err:`, err.message)});
            }
          }
        }
      }
    });
  }

  async upsertRouteToTable(dest, gateway, intf, tableName, metric, af = 4, type = "unicast") {
    let replace = false;
    // check if exists (dest, gateway, int, tableName, metric=null, af)
    const currentRules = await routing.searchRouteRules(dest, null, intf, tableName, null, af);
    this.log.debug(`[upsertRoute] search routes found (-${af} ${dest} dev ${intf} table ${tableName}): ${JSON.stringify(currentRules)}`);
    if (currentRules && currentRules.length > 0) {
      replace = true;
    }
    await routing.addRouteToTable(dest, gateway, intf, tableName, metric, af, replace, type).catch((err) => {
      this.log.warn(`fail to ${replace?'replace':'add' } route (${dest} via ${gateway} dev ${intf} table ${tableName}), err:`, err.message);
    });

    // remove but keep the newly added rule
    if (currentRules && currentRules.length > 0) {
      for (const rule of currentRules) {
        const rulemetric = this._getRouteRuleMetric(rule);
        const rulegateway = this._getRouteRuleGateway(rule);
        if ( ((!metric && !rulemetric) || rulemetric == metric) && ((!rulegateway && !gateway) || rulegateway == gateway) ){
          continue;
        }
        const cmd = `sudo ip -${af} route del ${rule} dev ${intf} table ${tableName}`;
        this.log.debug(`[upsertRoute] remove route from table ${tableName}: ${cmd}`);
        await exec(cmd).catch((err) => {this.log.warn(`fail to delete route`, err.message)});
      }
    }
  }

  _getRouteRuleMetric(rule) {
    const matches = rule.match(/metric\s(\d+)/);
    if (matches && matches.length >= 1){
      return matches[1];
    }
    const preferences = rule.match(/preference\s(\d+)/);
    if (preferences && preferences.length >= 1){
      return preferences[1];
    }

    return null;
  }

  _getRouteRuleGateway(rule) {
    const matches = rule.match(/via\s([\w:.]+)/);
    if (matches && matches.length >= 1){
      return matches[1];
    }

    return null;
  }

  async _removeMainRoutes(af=null) {
      // remove all default route in main table
      let routeRemoved = false;
      if (!af || af == 4) {
        do {
          await routing.removeRouteFromTable("default", null, null, routing.RT_MAIN).then(() => {
            routeRemoved = true;
          }).catch((err) => {
            routeRemoved = false;
            this.log.warn('fail to remove route default from table main, err:', err.message)
          });
        } while (routeRemoved)
      }

      if (!af || af == 6) {
        do {
          await routing.removeRouteFromTable("default", null, null, routing.RT_MAIN, 6).then(() => {
            routeRemoved = true;
          }).catch((err) => {
            routeRemoved = false;
            this.log.warn('fail to remove route default from table main, err:', err.message)
          });
        } while (routeRemoved)
      }
      if (!af || af == 4)
        await this._removeCachedDnsRoutes(4);
      if (!af || af == 6)
        await this._removeCachedDnsRoutes(6);
  }

  async _removeCachedDnsRoutes(af) {
    if (!_.isObject(this._dnsRoutes)) {
      this._dnsRoutes = {};
      return;
    }
    for (const inf of Object.keys(this._dnsRoutes)) {
      for (const dnsRoute of this._dnsRoutes[inf].filter(i => i.af == af)) {
        await routing.removeRouteFromTable(dnsRoute.dest, dnsRoute.gw, dnsRoute.viaIntf, dnsRoute.tableName || routing.RT_MAIN, af).catch((err) => {
          this.log.debug(`fail to remove dns route ${dnsRoute.dest} from table ${dnsRoute.tableName || routing.RT_MAIN}, err:`, err.message);
        });
      }
      this._dnsRoutes[inf] = this._dnsRoutes[inf].filter(i => i.af != af);
    }
  }

  async _removeWanRoutes(intfPlugins, af = null) {
    await this._removeDeviceRouting(intfPlugins, routing.RT_GLOBAL_DEFAULT, af);
    await this._removeDeviceRouting(intfPlugins, routing.RT_GLOBAL_LOCAL, af);
    await this._removeDeviceDnsRouting(intfPlugins, af);
    await this._removeDeviceDefaultRouting(intfPlugins, routing.RT_MAIN, af);
  }

  // set a much lower priority for inactive WAN, the minimal metric will be 1 because settings metric to 0 in ipv6 will result in metric falling back to 1024
  _wanMetric(status, carrier, ready = status.ready) {
    return status.seq + 1 + (ready ? 0 : 100) + (carrier == '1' ? 0 : 10);
  }

  // a ready WAN left inactive while a lower-priority backup carries traffic (held by backupFailback or backup.failback off)
  // gets the unready metric, so the kernel doesn't route around the hold
  _keptBehind(status) {
    return status.active !== true && Object.values(this._wanStatus).some(s => s.backup && s.active === true && s.seq > status.seq);
  }

  _standbyWanMetric(status, carrier) {
    return this._wanMetric(status, carrier, status.ready && !this._keptBehind(status));
  }

  // in the given order, the first ready WAN that the holder doesn't hold becomes active and the others inactive
  _activateFirstReady(names, holder = null) {
    let activeIntf = null;
    for (const name of names) {
      this._wanStatus[name].active = this._wanStatus[name].ready && !activeIntf && !this._isHeld(this._wanStatus[name], holder);
      if (this._wanStatus[name].active)
        activeIntf = name;
    }
    return activeIntf;
  }

  // whether a WAN back to ready takes traffic from the current one. backupFailback covers backup to primary,
  // backup.failback among backups (both default on), failback among primary_standby viaIntfs (default off)
  _takesOver(status, current) {
    if (!current)
      return true;
    const settings = this.networkConfig.default || {};
    if (!status.backup && current.backup)
      return settings.backupFailback !== false;
    if (settings.type === 'load_balance' && !status.backup)
      return true;
    const failback = status.backup ? _.get(settings, 'backup.failback') !== false : !!settings.failback;
    return failback && status.seq < current.seq;
  }

  // the backup carrying traffic when an apply starts, read before the apply changes any selection
  _holdingBackup() {
    return Object.values(this._wanStatus).find(s => s.backup && s.active === true && s.ready === true) || null;
  }

  // a ready WAN stays inactive while the backup holding traffic would not hand it over
  _isHeld(status, holder) {
    return !!holder && status !== holder && !this._takesOver(status, holder);
  }

  // upsert one WAN's subnet, default and DNS routes in global_local/global_default/main
  async _installWanRoutes(viaIntf, viaIntfPlugin, state, metric, af, {ipv6, ipv6Default, dns = true}) {
    if (!af || af == 4) {
      if (state && state.ip4s) {
        for (const ip4 of state.ip4s) {
          const addr = new Address4(ip4);
          const networkAddr = addr.startAddress();
          const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
          await this.upsertRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_LOCAL, metric).catch((err) => { });
          await this.upsertRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_DEFAULT, metric).catch((err) => { });
        }
      } else {
        this.log.error("Failed to get ip4 of global default interface " + viaIntf);
      }
    }
    if ((!af || af == 6) && ipv6) {
      if (state && state.ip6) {
        for (const ip6Addr of state.ip6) {
          const addr = new Address6(ip6Addr);
          const networkAddr = addr.startAddress();
          const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
          await this.upsertRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_LOCAL, metric, 6).catch((err) => { });
          await this.upsertRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => { });
        }
      } else {
        this.log.info("No ip6 found on global default interface " + viaIntf);
      }
    }

    const gw = await routing.getInterfaceGWIP(viaIntf);
    if (!af || af == 4) {
      if (gw) { // IPv4 default route for inactive WAN is still required for WAN connectivity check
        await this.upsertRouteToTable("default", gw, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 4).catch((err) => { });
        await this.upsertRouteToTable("default", gw, viaIntf, routing.RT_MAIN, metric, 4).catch((err) => { });
        // add route for DNS nameserver IP in global_default table
        const dns4 = dns ? await viaIntfPlugin.getDns4Nameservers() : null;
        if (_.isArray(dns4) && dns4.length !== 0) {
          for (const dnsIP of dns4) {
            if (dnsIP === gw) continue;
            await this.upsertRouteToTable(dnsIP, gw, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 4).catch((err) => {
              this.log.error(`Failed to add route to ${routing.RT_GLOBAL_DEFAULT} for dns ${dnsIP} via ${gw} dev ${viaIntf}`, err.message);
            });
            // update all dns routes via the same interface but with new metrics in main table
            await this.upsertRouteToTable(dnsIP, gw, viaIntf, routing.RT_MAIN, metric, 4).then(() => {
              this._updateDnsRouteCache(dnsIP, gw, viaIntf, metric, routing.RT_MAIN);
            }).catch((err) => {
              this.log.error(`Failed to add route to main for dns ${dnsIP} via ${gw} dev ${viaIntf}`, err.message);
            });
          }
        }
      } else {
        this.log.error("Failed to get gateway IP of global default interface " + viaIntf);
      }
    }

    const gw6 = await routing.getInterfaceGWIP(viaIntf, 6);
    if ((!af || af == 6) && ipv6) {
      if (gw6 && ipv6Default) {
        await this.upsertRouteToTable("default", gw6, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => { });
        await this.upsertRouteToTable("default", gw6, viaIntf, routing.RT_MAIN, metric, 6).catch((err) => { });
        // add route for ipv6 DNS nameserver IP in global_default table
        const dns6 = dns ? await viaIntfPlugin.getRoutableDns6Nameservers() : null;
        if (_.isArray(dns6) && dns6.length !== 0 ){
          for (const dns6IP of dns6) {
            if (dns6IP === gw6) continue;
            await this.upsertRouteToTable(dns6IP, gw6, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => {
              this.log.error(`Failed to add route ipv6 to ${routing.RT_GLOBAL_DEFAULT} for dns ${dns6IP} via ${gw6} dev ${viaIntf}`, err.message);
            });
            // update all dns routes via the same interface but with new metrics in main table
            await this.upsertRouteToTable(dns6IP, gw6, viaIntf, routing.RT_MAIN, metric, 6).then(() => {
              this._updateDnsRouteCache(dns6IP, gw6, viaIntf, metric, routing.RT_MAIN, 6);
            }).catch((err) => {
              this.log.error(`Failed to add route to main for dns ${dns6IP} via ${gw6} dev ${viaIntf}`, err.message);
            });
          }
        }

      } else {
        this.log.info("IPv6 gateway is not defined on global default interface " + viaIntf);
      }
    }
  }

  // load_balance backups carry traffic only while no nextHop is active, one at a time
  async _applyBackupWanRoutes(af, holder) {
    const backups = Object.keys(this._wanStatus).filter((i) => this._wanStatus[i].backup).sort((i, j) => this._wanStatus[i].seq - this._wanStatus[j].seq);
    if (backups.length === 0)
      return;
    // an apply for one address family keeps the selection, only a full apply changes it
    if (!af) {
      if (Object.keys(this._wanStatus).some((i) => !this._wanStatus[i].backup && this._wanStatus[i].active === true)) {
        for (const viaIntf of backups)
          this._wanStatus[viaIntf].active = false;
      } else {
        this._activateFirstReady(backups, holder);
      }
    }
    for (const viaIntf of backups) {
      const status = this._wanStatus[viaIntf];
      const state = await status.plugin.state();
      const carrier = state.carrier || 0;
      status.carrier = carrier;
      status.inUse = status.active === true;
      // IPv6 and DNS host routes of a standby backup would take that traffic from the multipath route,
      // including the DNS routes it left in main as a nextHop
      if (status.active !== true) {
        if (!_.isEmpty(this._dnsRoutes[viaIntf]))
          await this._removeDeviceDnsRouting([status.plugin], af);
        else
          // the cache is empty after a restart, but the DNS routes of a backup that was active can survive in the kernel,
          // e.g., a bridge WAN is not flushed at startup
          await this._removeUncachedDnsRoutes(viaIntf, status.plugin, af);
      }
      await this._installWanRoutes(viaIntf, status.plugin, state, this._standbyWanMetric(status, carrier), af, {
        ipv6: status.active === true,
        ipv6Default: status.active === true,
        dns: status.active === true
      });
    }
  }

  async _removeMainDnsRoutes(dnsIP, gw, viaIntf, af) {
    let dnsRouteRemoved = false;
    do {
      await routing.removeRouteFromTable(dnsIP, gw, viaIntf, routing.RT_MAIN, af).then(() => {
        dnsRouteRemoved = true;
      }).catch((err) => {
        dnsRouteRemoved = false;
      })
    } while (dnsRouteRemoved)
  }

  async _removeUncachedDnsRoutes(viaIntf, viaIntfPlugin, af) {
    if (!af || af == 4) {
      const gw = await routing.getInterfaceGWIP(viaIntf);
      const dns4 = gw ? await viaIntfPlugin.getDns4Nameservers() : null;
      for (const dnsIP of _.isArray(dns4) ? dns4 : []) {
        if (dnsIP !== gw)
          await this._removeMainDnsRoutes(dnsIP, gw, viaIntf, 4);
      }
    }
    if (!af || af == 6) {
      const gw6 = await routing.getInterfaceGWIP(viaIntf, 6);
      const dns6 = gw6 ? await viaIntfPlugin.getRoutableDns6Nameservers() : null;
      for (const dns6IP of _.isArray(dns6) ? dns6 : []) {
        if (dns6IP !== gw6)
          await this._removeMainDnsRoutes(dns6IP, gw6, viaIntf, 6);
      }
    }
  }

  // a standby backup's address or ready change only touches its own routes, no flush of the global tables
  async _refreshStandbyBackupRoutes(intf, af, opts = {}) {
    await lock.acquire(LOCK_SHARED, async () => {
      const status = this._wanStatus[intf];
      // a takeover in the meantime already installed it with its current address
      if (!status || !status.backup || status.active === true)
        return;
      const state = await status.plugin.state();
      await this._removeWanRoutes([status.plugin], af);
      // a primary_standby standby keeps its DNS routes, a load_balance one would take DNS traffic from the multipath route
      const dns = this.networkConfig.default.type === 'primary_standby';
      await this._installWanRoutes(intf, status.plugin, state, this._standbyWanMetric(status, state.carrier || 0), af, {ipv6: false, ipv6Default: false, dns});
      // a link coming up may change the source addresses the output SNAT rules use
      if (af == 4 || opts.snat)
        await this._refreshOutputSNATRules(4);
    });
  }

  _isStandbyBackup(intf) {
    const status = this._wanStatus && this._wanStatus[intf];
    return this.name === "global" && !!status && status.backup === true && status.active !== true;
  }

  _getActiveWANNames() {
    if (!this._wanStatus)
      return [];
    return Object.keys(this._wanStatus)
      .filter((i) => this._wanStatus[i].active === true)
      .sort((a, b) => this._wanStatus[a].seq - this._wanStatus[b].seq);
  }

  async _applyActiveGlobalDefaultRouting(inAsyncContext = false, af = null) {
    this.meterApplyActiveGlobalDefaultRouting();
    let wanSwitched = false;
    // async context and apply/flush context should be mutually exclusive, so they acquire the same LOCK_SHARED
    await lock.acquire(inAsyncContext ? LOCK_SHARED : LOCK_APPLY_ACTIVE_WAN, async () => {
      const activeWANsBefore = this._getActiveWANNames();
      // the active WANs the subscribers of wan_switched were last set up for
      if (this._notifiedActiveWANs === undefined)
        this._notifiedActiveWANs = activeWANsBefore;
      const holder = this._holdingBackup();
      // flush global default routing table, no need to touch global static routing table here
      const type = this.networkConfig.default.type || "single";
      if (type === 'primary_standby' && this.pluginConfig && this.pluginConfig.smooth_failover) {
        await this._removeWanRoutes(this.getUnreadyWANPlugins(), af);
      } else {
        await routing.flushRoutingTable(routing.RT_GLOBAL_DEFAULT, af);
        await routing.flushRoutingTable(routing.RT_GLOBAL_LOCAL, af);
      }

      if (type !== 'primary_standby' || !this.pluginConfig || !this.pluginConfig.smooth_failover) {
        await this._removeMainRoutes(af);
      }

      // add an unreachable route with lower preference in routing table to prevent traffic from falling through to other WAN's routing table
      if (type == "primary_standby") {
        await routing.addRouteToTable("default", null, null, routing.RT_GLOBAL_DEFAULT, 65536, 6, false, "unreachable").catch((err) => {});
      }

      switch (type) {
        case "single":
        case "primary_standby": {
          let activeIntfFound = false;
          let inUseIntfFound = false;
          const viaIntfs = Object.keys(this._wanStatus).sort((i, j) => this._wanStatus[i].seq - this._wanStatus[j].seq); // sort by seq in ascending order
          const lastActiveIntf = viaIntfs.filter((i) => this._wanStatus[i].active === true).pop() || null;
          const currentActiveIntf = this._activateFirstReady(viaIntfs, holder);
          for (const viaIntf of viaIntfs) {
            const viaIntfPlugin = this._wanStatus[viaIntf].plugin;
            const state = await viaIntfPlugin.state();
            const ready = this._wanStatus[viaIntf].ready;
            const carrier = state.carrier || 0;
            if (this._wanStatus[viaIntf].active) {
              activeIntfFound = true;
            }
            // the active intf is the inUse intf, if no active intf, the first carrier==1 intf is the inUse intf
            if (activeIntfFound) {
              if (this._wanStatus[viaIntf].active) {
                for (const k of Object.keys(this._wanStatus)) {
                  if (k !== viaIntf) this._wanStatus[k].inUse = false;
                }
                this._wanStatus[viaIntf].inUse = true;
                inUseIntfFound = true;
              } else {
                this._wanStatus[viaIntf].inUse = false;
              }
            } else {
              this._wanStatus[viaIntf].inUse = (carrier == '1' && !inUseIntfFound);
              if (this._wanStatus[viaIntf].inUse) {
                inUseIntfFound = true;
              }
            }
            const metric = this._standbyWanMetric(this._wanStatus[viaIntf], carrier);
            // only add IPv6 routes for primary WAN for primary_standby mode
            // do not add IPv6 default route for inactive WAN under dual WAN setup, WAN connectivity check only uses IPv4
            await this._installWanRoutes(viaIntf, viaIntfPlugin, state, metric, af, {
              ipv6: this._wanStatus[viaIntf].active === true || type !== 'primary_standby',
              ipv6Default: ready || type === "single"
            });
          }

          if (!inUseIntfFound) {
            const firstIntf = Object.keys(this._wanStatus).sort((i, j) => this._wanStatus[i].seq - this._wanStatus[j].seq)[0];
            if (firstIntf) this._wanStatus[firstIntf].inUse = true;
          }

          if (type === 'primary_standby' && this.pluginConfig && this.pluginConfig.smooth_failover) {
            // remove ipv6 default route from last active interface
            if (lastActiveIntf && lastActiveIntf !== currentActiveIntf) {
              const gw6 = await routing.getInterfaceGWIP(lastActiveIntf, 6);
              await routing.removeRouteFromTable("default", gw6, lastActiveIntf, routing.RT_GLOBAL_DEFAULT, 6).catch((err) => { });
              await routing.removeRouteFromTable("default", gw6, lastActiveIntf, routing.RT_MAIN, 6).catch((err) => { });
            }
          }

          break;
        }
        case "load_balance": {
          const multiPathDesc = [];
          const multiPathDesc6 = [];
          const hasBackups = Object.values(this._wanStatus).some(s => s.backup);
          for (const viaIntf of Object.keys(this._wanStatus).filter((i) => !this._wanStatus[i].backup)) {
            const viaIntfPlugin = this._wanStatus[viaIntf].plugin;
            const ready = this._wanStatus[viaIntf].ready;
            const weight = this._wanStatus[viaIntf].weight || 50;
            const state = await viaIntfPlugin.state();
            const carrier = state.carrier || 0;
            // with backups an apply for one address family keeps the selection, as it does for the backups
            if (!af || !hasBackups)
              this._wanStatus[viaIntf].active = ready && !this._isHeld(this._wanStatus[viaIntf], holder);
            const active = this._wanStatus[viaIntf].active === true;
            this._wanStatus[viaIntf].carrier = carrier;
            this._wanStatus[viaIntf].inUse = active;

            const metric = this._standbyWanMetric(this._wanStatus[viaIntf], carrier);
            if (!af || af == 4) {
              if (state && state.ip4s) {
                for (const ip4 of state.ip4s) {
                  const addr = new Address4(ip4);
                  const networkAddr = addr.startAddress();
                  const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
                  await routing.addRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_LOCAL, metric).catch((err) => { });
                  await routing.addRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_DEFAULT, metric).catch((err) => { });
                }
              } else {
                this.log.error("Failed to get ip4 of global default interface " + viaIntf);
              }
            }
            if (!af || af == 6) {
              if (state && state.ip6) {
                for (const ip6Addr of state.ip6) {
                  const addr = new Address6(ip6Addr);
                  const networkAddr = addr.startAddress();
                  const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
                  await routing.addRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_LOCAL, metric, 6).catch((err) => { });
                  await routing.addRouteToTable(cidr, null, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => { });
                }
              } else {
                this.log.info("No ip6 found on global default interface " + viaIntf);
              }
            }
            const gw = await routing.getInterfaceGWIP(viaIntf);
            const gw6 = await routing.getInterfaceGWIP(viaIntf, 6);
            if (!af || af == 4) {
              if (gw) {
                // add a default route with higher metric if it is inactive. A default route is needed for WAN connectivity check, e.g., ping -I eth0 1.1.1.1
                if (active) {
                  multiPathDesc.push({ nextHop: gw, dev: viaIntf, weight: weight });
                } else {
                  await routing.addRouteToTable("default", gw, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 4).catch((err) => { });
                  await routing.addRouteToTable("default", gw, viaIntf, routing.RT_MAIN, metric, 4).catch((err) => { });
                }
                // add route for DNS nameserver IP in global_default table
                const dns = await viaIntfPlugin.getDns4Nameservers();
                if (_.isArray(dns) && dns.length !== 0) {
                  for (const dnsIP of dns) {
                    if (dnsIP === gw) continue;
                    await routing.addRouteToTable(dnsIP, gw, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 4, true).catch((err) => {
                      this.log.error(`Failed to add route to ${routing.RT_GLOBAL_DEFAULT} for dns ${dnsIP} via ${gw} dev ${viaIntf}`, err.message);
                    });
                    // remove all dns routes via the same interface but with different metrics in main table
                    await this._removeMainDnsRoutes(dnsIP, gw, viaIntf, 4);
                    await routing.addRouteToTable(dnsIP, gw, viaIntf, routing.RT_MAIN, metric, 4, true).catch((err) => {
                      this.log.error(`Failed to add route to main for dns ${dnsIP} via ${gw} dev ${viaIntf}`, err.message);
                    });
                    this._updateDnsRouteCache(dnsIP, gw, viaIntf, metric, routing.RT_MAIN, 4);
                  }
                }
              } else {
                this.log.error("Failed to get IPv4 gateway of global default interface " + viaIntf);
              }
            }

            if (!af || af == 6) {
              if (gw6) {
                if (active) {
                  multiPathDesc6.push({ nextHop: gw6, dev: viaIntf, weight: weight });
                } else {
                  // do not add IPv6 default route for inactive WAN, WAN connectivity check only uses IPv4
                  /*
                  const metric = this._wanStatus[viaIntf].seq + 100;
                  await routing.addRouteToTable("default", gw6, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 6).catch((err) => { });
                  await routing.addRouteToTable("default", gw6, viaIntf, routing.RT_MAIN, metric, 6).catch((err) => { });
                  */
                }
                // add route for ipv6 DNS nameserver IP in global_default table
                const dns6 = await viaIntfPlugin.getRoutableDns6Nameservers();
                if (_.isArray(dns6) && dns6.length !== 0) {
                  for (const dns6IP of dns6) {
                    if (dns6IP === gw6) continue;
                    await routing.addRouteToTable(dns6IP, gw6, viaIntf, routing.RT_GLOBAL_DEFAULT, metric, 6, true).catch((err) => {
                      this.log.error(`Failed to add route to ${routing.RT_GLOBAL_DEFAULT} for dns ${dns6IP} via ${gw6} dev ${viaIntf}`, err.message);
                    });
                    // remove all ipv6 dns routes via the same interface but with different metrics in main table
                    await this._removeMainDnsRoutes(dns6IP, gw6, viaIntf, 6);
                    await routing.addRouteToTable(dns6IP, gw6, viaIntf, routing.RT_MAIN, metric, 6, true).catch((err) => {
                      this.log.error(`Failed to add route to main for dns ${dns6IP} via ${gw6} dev ${viaIntf}`, err.message);
                    });
                    this._updateDnsRouteCache(dns6IP, gw6, viaIntf, metric, routing.RT_MAIN, 6);
                  }
                }
              } else {
                this.log.info("Failed to get IPv6 gateway of global default interface " + viaIntf);
              }
            }
          }
          if (multiPathDesc.length > 0) {
            await routing.addMultiPathRouteToTable("default", routing.RT_GLOBAL_DEFAULT, 4, 1, ...multiPathDesc).catch((err) => { });
            await routing.addMultiPathRouteToTable("default", routing.RT_MAIN, 4, 1, ...multiPathDesc).catch((err) => { });
          }
          if (multiPathDesc6.length > 0) {
            await routing.addMultiPathRouteToTable("default", routing.RT_GLOBAL_DEFAULT, 6, 1, ...multiPathDesc6).catch((err) => { });
            await routing.addMultiPathRouteToTable("default", routing.RT_MAIN, 6, 1, ...multiPathDesc6).catch((err) => { });
          }
          // after the multipath route, so a ready backup is never the only default route meanwhile
          await this._applyBackupWanRoutes(af, holder);
          if (!Object.keys(this._wanStatus).some((i) => this._wanStatus[i].active === true)) {
            for (const k of Object.keys(this._wanStatus)) {
              this._wanStatus[k].inUse = false;
            }
            const firstCarrierIntf = Object.keys(this._wanStatus)
              .sort((i, j) => this._wanStatus[i].seq - this._wanStatus[j].seq)
              .find((i) => this._wanStatus[i].carrier == '1');
            if (firstCarrierIntf) {
              this._wanStatus[firstCarrierIntf].inUse = true;
            }
          }

          break;
        }
        default:
      }
      await this._refreshOutputSNATRules(af);
      this.processWANConnChange(); // no need to await, call this func again to ensure led is set correctly
      const activeWANsAfter = this._getActiveWANNames();
      wanSwitched = !_.isEqual(activeWANsBefore, activeWANsAfter);
      if (wanSwitched)
        this.log.info(`Active WAN changed: ${activeWANsBefore} -> ${activeWANsAfter}`);
    });
    return wanSwitched;
  }

  async _applyActiveGlobalDefaultRoutingAndNotify(inAsyncContext = false, af = null) {
    const wanSwitched = await this._applyActiveGlobalDefaultRouting(inAsyncContext, af);
    // a full apply installs the new WAN status before this, so a gap it starts is seen as no active WAN before and after
    if (wanSwitched || _.isEmpty(this._getActiveWANNames())) {
      this._notifyWANSwitched();
    } else if (!inAsyncContext) {
      // a full apply that changes the WANs, e.g. reordered by config, keeps the status by seq, so it is no switch here and the
      // loader re-applies the subscribers of the routing config directly: they are now set up for these WANs
      this._notifiedActiveWANs = this._getActiveWANNames();
      delete this._wanGapStartTs;
    }
    return wanSwitched;
  }

  // subscribers (wireguard, dns, upnp...) rebuild on wan_switched, which takes a full reapply. With no active WAN they can only
  // be set up broken and are rebuilt again when a WAN is back, often the same one, e.g. a Wi-Fi WAN switching uplinks, so a gap
  // of no active WAN is not notified, and the WANs that come back only if they differ from what the subscribers were set up for
  _notifyWANSwitched() {
    const activeWANs = this._getActiveWANNames();
    if (_.isEmpty(activeWANs)) {
      if (this._wanGapStartTs === undefined) {
        this._wanGapStartTs = Date.now() / 1000;
        this.log.info(`No active WAN, keep wan_switched subscribers on ${this._notifiedActiveWANs}`);
      }
      return;
    }
    const gapStartTs = this._wanGapStartTs;
    delete this._wanGapStartTs;
    // a reapply during the gap, e.g. on the DHCP lease's ipchange, set up the subscribers it applied with no active WAN
    const reappliedInGap = gapStartTs !== undefined && (pl.isApplyInProgress() || (pl.getLastAppliedTimestamp() || 0) >= gapStartTs);
    if (!reappliedInGap && _.isEqual(activeWANs, this._notifiedActiveWANs)) {
      this.log.info(`Active WAN is back to ${activeWANs}, no need to notify wan_switched`);
      return;
    }
    this._notifiedActiveWANs = activeWANs;
    this.propagateEvent(event.buildEvent(event.EVENT_WAN_SWITCHED, {}));
  }

  // the WAN names of a routing config, in every shape apply() reads them from below. A name too many only keeps a WAN in
  // the published status, one too few hides it, so this errs towards taking a key it does not apply
  _configWanNames(networkConfig) {
    const settings = _.get(networkConfig, "default");
    if (!settings)
      return [];
    const names = [settings.viaIntf, settings.viaIntf2];
    for (const key of ["viaIntfs", "backup.viaIntfs"]) {
      const viaIntfs = _.get(settings, key);
      if (_.isArray(viaIntfs))
        names.push(...viaIntfs);
    }
    if (_.isArray(settings.nextHops))
      names.push(...settings.nextHops.map(n => n && n.viaIntf));
    return names.filter(name => _.isString(name));
  }

  // the WANs firewalla has heard of: the ones of the config before this one. On the first config of the process those of
  // that config itself, a restart makes no WAN new to firewalla, which reloads the whole config on one
  configure(networkConfig) {
    if (networkConfig !== this.networkConfig)
      this._knownWans = this._configWanNames(this.networkConfig || networkConfig);
    super.configure(networkConfig);
  }

  // a primary inherits ready/active by seq from the last apply's primary, a backup by name from the same backup, so reordering
  // the backups neither creates nor drops the one holding traffic. switchedOnLoss is what a lost interface
  // reports as wanSwitched, and only if it was active when switchedOnlyIfActive is set
  async _addWanStatus(wanStatus, viaIntf, viaIntfPlugin, seq, lastWanStatus, changeDescs, switchedOnLoss, switchedOnlyIfActive, backup = false) {
    this.subscribeChangeFrom(viaIntfPlugin);
    wanStatus[viaIntf] = {
      active: false,
      ready: true
    };
    const last = backup
      ? (lastWanStatus[viaIntf] && lastWanStatus[viaIntf].backup ? lastWanStatus[viaIntf] : null)
      : Object.values(lastWanStatus).find(s => s.seq === seq && !s.backup);
    if (last) {
      wanStatus[viaIntf].active = last.active;
      wanStatus[viaIntf].ready = last.ready;
    }
    // a Wi-Fi WAN switched to another uplink is a new WAN for its ready, not the lost uplink it replaces, while no other WAN
    // is ready: traffic then has no way out anyway, and the first check judges it as it does a new WAN. With another WAN
    // ready it waits for that check, so a working WAN is not left for an untested one
    // taken on every apply, so a change marked while the WAN was ready does not linger for a later apply
    const uplinkChanged = Boolean(viaIntfPlugin.takeUplinkChange && viaIntfPlugin.takeUplinkChange());
    if (last && !last.ready && uplinkChanged
      && !Object.keys(lastWanStatus).some(i => i !== viaIntf && lastWanStatus[i].ready === true)) {
      this.log.info(`${viaIntf} switched to another uplink while no other WAN is ready, taking it as ready until its first check`);
      wanStatus[viaIntf].ready = true;
      wanStatus[viaIntf].untested = true;
      viaIntfPlugin.markReadyUntilChecked();
    }
    if (backup)
      wanStatus[viaIntf].backup = true;
    // a WAN the config has just added holds a default or another WAN's ready until its first check here, and firewalla has
    // not heard of it. Not a WAN that was in the config before, even with no status of it yet, as on the first apply after
    // a restart: leaving one out of a publish makes firewalla read the WANs that are in it as every WAN there is
    const added = _.isArray(this._knownWans) && !this._knownWans.includes(viaIntf);
    const lastOfIntf = lastWanStatus[viaIntf];
    if (added || (lastOfIntf && lastOfIntf.untested))
      wanStatus[viaIntf].untested = true;
    if (added || (lastOfIntf && lastOfIntf.unannounced))
      wanStatus[viaIntf].unannounced = true;
    if (await viaIntfPlugin.isInterfacePresent() === false) {
      delete wanStatus[viaIntf].untested;
      // need to publish wan conn change events if it was ready previously
      if (wanStatus[viaIntf].ready === true) {
        delete wanStatus[viaIntf].unannounced;
        changeDescs.push({
          intf: viaIntf,
          ready: false,
          wanSwitched: switchedOnLoss && (!switchedOnlyIfActive || wanStatus[viaIntf].active === true),
          failures: [{type: "carrier"}]
        });
      }
      // directly mark ready to false if interface does not exist at the moment
      wanStatus[viaIntf].ready = false;
      wanStatus[viaIntf].active = false;
    }
    wanStatus[viaIntf].seq = seq;
    wanStatus[viaIntf].plugin = viaIntfPlugin;
  }

  // the backup WANs of the config, without the names that are already a WAN
  _backupIntfs(settings, primaryIntfs) {
    const backups = [];
    const viaIntfs = _.get(settings, 'backup.viaIntfs');
    for (const viaIntf of _.isArray(viaIntfs) ? viaIntfs : []) {
      if (primaryIntfs.includes(viaIntf) || backups.includes(viaIntf)) {
        this.log.error(`${viaIntf} is already a WAN, ignore it as a backup`);
        continue;
      }
      backups.push(viaIntf);
    }
    return backups;
  }

  // backups rank after the primary WANs, from seq on
  async _addBackupWans(wanStatus, backups, seq, lastWanStatus, changeDescs) {
    for (const viaIntf of backups) {
      const viaIntfPlugin = pl.getPluginInstance("interface", viaIntf);
      if (!viaIntfPlugin)
        this.fatal(`Cannot find global default backup interface plugin ${viaIntf}`);
      await this._addWanStatus(wanStatus, viaIntf, viaIntfPlugin, seq++, lastWanStatus, changeDescs, true, true, true);
    }
  }

  async apply() {
    if (!this.networkConfig) {
      this.fatal(`Network config for ${this.name} is not set`);
      return;
    }

    await lock.acquire(LOCK_SHARED, async () => {
      const lastWanStatus = this._wanStatus || {};
      if (!this._wanStatus)
        this._wanStatus = {};
      this._pendingChangeDescs = this._pendingChangeDescs || [];
      const wanStatus = {};

      switch (this.name) {
        case "global": {
          for (let type of Object.keys(this.networkConfig)) {
            const settings = this.networkConfig[type];
            switch (type) {
              case "default": {
                const defaultRoutingType = settings.type || "single";
                let changeDescs = [];
                switch (defaultRoutingType) {
                  case "single":
                  case "primary_standby": {
                    const viaIntfs = [];
                    // new key that can contain more than two wans for primary_standby
                    if (_.isArray(settings.viaIntfs))
                      viaIntfs.push(...settings.viaIntfs);
                    else {
                      // old keys that hardcodes two wans
                      if (settings.viaIntf)
                        viaIntfs.push(settings.viaIntf);
                      if (settings.viaIntf2)
                        viaIntfs.push(settings.viaIntf2);
                    }
                    const backups = defaultRoutingType === "primary_standby" ? this._backupIntfs(settings, viaIntfs) : [];
                    for (let seq = 0; seq < viaIntfs.length; seq++) {
                      const viaIntf = viaIntfs[seq];
                      const viaIntfPlugin = pl.getPluginInstance("interface", viaIntf);
                      if (!viaIntfPlugin)
                        this.fatal(`Cannot find global default interface plugin ${viaIntf}`);
                      await this._addWanStatus(wanStatus, viaIntf, viaIntfPlugin, seq, lastWanStatus, changeDescs, viaIntfs.length + backups.length > 1, true);
                    }
                    await this._addBackupWans(wanStatus, backups, viaIntfs.length, lastWanStatus, changeDescs);
                    break;
                  }
                  case "load_balance": {
                    const nextHops = settings.nextHops;
                    let seq = 0;
                    for (let nextHop of nextHops) {
                      const viaIntf = nextHop.viaIntf;
                      const viaIntfPlugin = pl.getPluginInstance("interface", viaIntf);
                      if (!viaIntfPlugin)
                        this.fatal(`Cannot find global default interface plugin ${viaIntf}`);
                      await this._addWanStatus(wanStatus, viaIntf, viaIntfPlugin, seq, lastWanStatus, changeDescs, true, false);
                      wanStatus[viaIntf].weight = nextHop.weight;
                      seq++;
                    }
                    await this._addBackupWans(wanStatus, this._backupIntfs(settings, nextHops.map(n => n.viaIntf)), seq, lastWanStatus, changeDescs);
                    const hashPolicy = settings.hashPolicy || "l3";
                    switch (hashPolicy) {
                      case "l4": {
                        await execFile("sudo", ["sysctl", "-w", "net.ipv4.fib_multipath_hash_policy=1"]).catch((err) => { });
                        // ipv6 multipath configuration is not supported yet in our image, but it will be supported in later kernel version
                        await execFile("sudo", ["sysctl", "-w", "net.ipv6.fib_multipath_hash_policy=1"]).catch((err) => { });
                        break;
                      }
                      case "l3":
                      default: {
                        await execFile("sudo", ["sysctl", "-w", "net.ipv4.fib_multipath_hash_policy=0"]).catch((err) => { });
                        // ipv6 multipath configuration is not supported yet in our image, but it will be supported in later kernel version
                        await execFile("sudo", ["sysctl", "-w", "net.ipv6.fib_multipath_hash_policy=0"]).catch((err) => { });
                      }
                    }
                    break;
                  }
                }
                // in apply context here
                this._wanStatus = wanStatus;
                await this._applyActiveGlobalDefaultRoutingAndNotify(false);
                for (const desc of changeDescs)
                  this._publishWANConnChangeWithStatus(desc);
                if (Object.keys(lastWanStatus).some(i => !wanStatus[i]))
                  this._wanRemoved = true;
                this._announceWANChanges();
                break;
              }
              case "static": {
                const routes = settings.routes || [];
                for (const route of routes) {
                  const { dest, gw, dev, af } = route;
                  if (!dest && !dev) {
                    this.log.error(`dest and dev should be specified for global static route`);
                    continue;
                  }
                  const ifacePlugin = pl.getPluginInstance("interface", dev);
                  if (!ifacePlugin) {
                    this.log.error(`Static route dest interface plugin ${dev} not found`);
                  } else {
                    // use allow IPs in wireguard to implement static route on wireguard interface
                    if (ifacePlugin instanceof WireguardInterfacePlugin) {
                      this.log.error(`Cannot use wireguard interface ${dev} as dev in static route`);
                      continue;
                    } else {
                      this.subscribeChangeFrom(ifacePlugin);
                    }
                  }
                  let iface = dev;
                  if (iface.includes(":")) {
                    // virtual interface, need to strip suffix
                    iface = dev.substr(0, dev.indexOf(":"));
                  }
                  await routing.addRouteToTable(dest, gw, iface, routing.RT_STATIC, null, af).catch((err) => {
                    this.log.error(`Failed to add static global route`, route, err.message);
                  });
                }
                break;
              }
              default:
                this.log.error(`Unsupported routing type for ${this.name}: ${type}`);
            }
          }
          break;
        }
        default: {
          for (let type of Object.keys(this.networkConfig)) {
            const settings = this.networkConfig[type];
            switch (type) {
              case "default": {
                const viaIntf = settings.viaIntf;
                const viaIntfPlugin = pl.getPluginInstance("interface", viaIntf);
                let iface = this.name;
                if (iface.includes(":")) {
                  // virtual interface, need to strip suffix
                  iface = this.name.substr(0, this.name.indexOf(":"));
                }
                if (viaIntfPlugin) {
                  this.subscribeChangeFrom(viaIntfPlugin);
                  wanStatus[viaIntf] = {
                    active: true, // always set active to true for non-global routing plugin
                    ready: true,
                    seq: 0,
                    plugin: viaIntfPlugin
                  };
                  // local and default routing table accesible to the interface
                  await routing.createPolicyRoutingRule("all", iface, `${viaIntf}_local`, 2001);
                  await routing.createPolicyRoutingRule("all", iface, `${viaIntf}_default`, 7001);
                  await routing.createPolicyRoutingRule("all", iface, `${viaIntf}_local`, 2001, null, 6);
                  await routing.createPolicyRoutingRule("all", iface, `${viaIntf}_default`, 7001, null, 6);
                } else {
                  this.fatal(`Cannot find global default interface plugin ${viaIntf}`)
                }
                this._wanStatus = wanStatus;
                break;
              }
              default:
                this.log.error(`Unsupported routing type for ${this.name}: ${type}`);
            }
          }
        }
      }
    });
  }

  getInUseWANPlugins() {
    if (!this._wanStatus) return null;
    return Object.keys(this._wanStatus)
      .filter((i) => this._wanStatus[i].inUse === true)
      .sort((a, b) => this._wanStatus[a].seq - this._wanStatus[b].seq)
      .map((i) => this._wanStatus[i].plugin);
  }

  getActiveWANPlugins() {
    if (this._wanStatus)
      return Object.keys(this._wanStatus).filter(i => this._wanStatus[i].active).sort((a, b) => this._wanStatus[a].seq - this._wanStatus[b].seq).map(i => this._wanStatus[i].plugin);
    else
      return null;
  }

  getUnreadyWANPlugins() {
    if (this._wanStatus){
      return Object.keys(this._wanStatus).filter(i => this._wanStatus[i].ready == false).map(i => this._wanStatus[i].plugin);
    }
    else
      return null;
  }

  getAllWANPlugins() {
    if (this._wanStatus)
      return Object.keys(this._wanStatus).sort((a, b) => this._wanStatus[a].seq - this._wanStatus[b].seq).map(i => this._wanStatus[i].plugin);
    else
      return null;
  }

  getPrimaryWANPlugin() {
    if (this._wanStatus) {
      const iface = Object.keys(this._wanStatus).sort((a, b) => this._wanStatus[a].seq - this._wanStatus[b].seq)[0];
      return this._wanStatus[iface].plugin;
    } else
      return null;
  }

  getWANConnStates() {
    if (this._wanStatus) {
      const result = {};
      Object.keys(this._wanStatus).sort((a, b) => this._wanStatus[a].seq - this._wanStatus[b].seq).forEach(i => {
        result[i] = {
          seq: this._wanStatus[i].seq,
          ready: this._wanStatus[i].ready,
          active: this._wanStatus[i].active,
          pendingTest: this._wanStatus[i].pendingTest,
          inUse: this._wanStatus[i].inUse,
        };
        if (this._wanStatus[i].backup)
          result[i].backup = true;
      });
      return result;
    }
    return null;
  }

  getWANConnState(name) {
    if (this._wanStatus && this._wanStatus[name]) {
      const result = {
        ready: this._wanStatus[name].ready,
        active: this._wanStatus[name].active,
        inUse: this._wanStatus[name].inUse,
      };
      if (this._wanStatus[name].backup)
        result.backup = true;
      return result;
    }
    return null;
  }

  onEvent(e) {
    if (!event.isLoggingSuppressed(e))
      this.log.info(`Received event on ${this.name}`, e);
    const eventType = event.getEventType(e);
    switch (eventType) {
      case event.EVENT_IP_CHANGE: {
        const payload = event.getEventPayload(e);
        const intf = payload && payload.intf;
        const intfPlugin = this._wanStatus[intf] && this._wanStatus[intf].plugin
        const type = (this.networkConfig && this.networkConfig.default && this.networkConfig.default.type) || "single";
        if (this._isStandbyBackup(intf)) {
          this._refreshStandbyBackupRoutes(intf, 4).catch((err) => {
            this.log.error(`Failed to refresh routes of standby backup WAN ${intf}`, err.message);
          });
          break;
        }
     
        if (type === 'primary_standby' && this.pluginConfig && this.pluginConfig.smooth_failover) {
          // update global default routes related to the interface
          if (intfPlugin && this.name == 'global') {
            this.refreshGlobalIntfRoutes(intf, 4);
            break;
          }
        }
        this._reapplyNeeded = true;
        pl.scheduleReapply();
        break;
      }
      case event.EVENT_IP6_CHANGE: {
        const payload = event.getEventPayload(e);
        const intf = payload && payload.intf;
        if (this._isStandbyBackup(intf)) {
          this._refreshStandbyBackupRoutes(intf, 6)
            .then(() => pl.publishChangeApplied())
            .catch((err) => {
              this.log.error(`Failed to refresh IPv6 routes of standby backup WAN ${intf}`, err.message);
            });
          break;
        }
        this.flush(6)
            .then(() => this._applyActiveGlobalDefaultRoutingAndNotify(true, 6))
            .then(() => {
              return pl.publishChangeApplied();
            })
            .catch((err) => {
              this.log.error(`Failed to apply active global default routes for IPv6 change event`, err.message);
            });
        break;
      }
      case event.EVENT_IF_UP: {
        if (this.name !== "global")
          return;
        const payload = event.getEventPayload(e);
        const intf = payload && payload.intf;
        for (const wan of Object.keys(this._wanStatus)) {
          const intfPlugin  = pl.getPluginInstance("interface", wan);
          // either intf is a wan interface or is an underlying interface of a wan interface
          if (intfPlugin && (
            wan === intf || 
            (_.isArray(intfPlugin.networkConfig.intf) && intfPlugin.networkConfig.intf.includes(intf)) || 
            (_.isString(intfPlugin.networkConfig.intf) && intfPlugin.networkConfig.intf === intf)
          ) && intfPlugin.isStaticIP()) {
            if (this._isStandbyBackup(wan)) {
              this._refreshStandbyBackupRoutes(wan, null, {snat: true}).catch((err) => {
                this.log.error(`Failed to refresh routes of standby backup WAN ${wan}`, err.message);
              });
              continue;
            }
            pl.acquireApplyLock(async () => {
              this._reapplyNeeded = true;
              this.propagateConfigChanged(Plugin.CHANGE_FULL);
              pl.scheduleReapply();
            }).catch((err) => {});
          }
        }
        break;
      }
      case event.EVENT_WAN_CONN_CHECK: {
        // this event is also handled in interface plugin, which is the upstream plugin of routing plugin,
        // onEvent of upstream plugin is already completed and wan interface internal state is updated before this function is invoked
        const payload = event.getEventPayload(e);
        if (!payload)
          return;
        if (this.name !== "global")
          return;
        const type = (this.networkConfig && this.networkConfig.default && this.networkConfig.default.type) || "single";
        const intf = payload.intf;
        const failures = payload.failures;
        if (!this._wanStatus[intf]) {
          this.log.warn(`Interface ${intf} is not defined in global routing plugin, ignore event`, e);
          return;
        }
        const currentStatus = this._wanStatus[intf];
        const intfPlugin = pl.getPluginInstance("interface", intf);
        if (!intfPlugin) {
          this.log.error(`Cannot find interface plugin ${intf} from wan_conn_check event`);
          return;
        }
        let carrierChanged = false;
        if(payload.carrier !== undefined && (payload.carrier !== currentStatus.carrier)) {
          carrierChanged = true;
          currentStatus.carrier = payload.carrier;
        }
        currentStatus.pendingTest = false;
        delete currentStatus.untested;
        let changeActiveWanNeeded = false;
        let changeDesc = null;
        if (currentStatus.ready && !intfPlugin.isReady()) {
          currentStatus.ready = false;
          if (currentStatus.active && type !== "single")
            changeActiveWanNeeded = true;

          changeDesc = {
            intf: intf,
            ready: false,
            wanSwitched: changeActiveWanNeeded,
            failures: failures
          };
        }
        if (!currentStatus.ready && intfPlugin.isReady()) {
          currentStatus.ready = true;
          // need to be stricter if inactive WAN is back to ready or fast failback if no WAN is active currently
          if (type === "load_balance" || type === "primary_standby")
            changeActiveWanNeeded = this._takesOver(currentStatus, this._wanStatus[this._getActiveWANNames()[0]]);
          changeDesc = {
            intf: intf,
            ready: true,
            wanSwitched: changeActiveWanNeeded,
            failures: failures
          };
        }
        if (changeDesc) {
          this.processWANConnChange(); // no need to await
          if (changeActiveWanNeeded) {
            this.scheduleApplyActiveGlobalDefaultRouting(changeDesc);
          } else {
            // move a standby backup's default route to its new ready/unready metric right away
            if (this._isStandbyBackup(intf)) {
              this._refreshStandbyBackupRoutes(intf, null).catch((err) => {
                this.log.error(`Failed to refresh routes of standby backup WAN ${intf}`, err.message);
              });
            }
            this._publishWANConnChangeWithStatus(changeDesc);
          }
        } else if (carrierChanged && type === "primary_standby") {
          if (currentStatus.carrier) {
            // is plugged
            const activeWanStatus = Object.values(this._wanStatus).filter(s => s.active).sort((a, b) => a.seq - b.seq);
            if (_.isEmpty(activeWanStatus)) {
              const inUseIntfs = Object.values(this._wanStatus).filter(s => s.inUse).sort((a, b) => a.seq - b.seq);
              if (this._takesOver(currentStatus, inUseIntfs[0]))
                this.scheduleApplyActiveGlobalDefaultRouting({intf:intf, ready: intfPlugin.isReady(),wanSwitched: true,failures: failures});
            }
          } else {
            // is unplugged
            if (currentStatus.inUse === true)
              this.scheduleApplyActiveGlobalDefaultRouting({intf:intf, ready: intfPlugin.isReady(),wanSwitched: true,failures: failures});
          }
        }
        // the publish above already carries this WAN in its status
        if (changeDesc)
          delete currentStatus.unannounced;
        this._announceWANChanges(intf, failures);
      }
      default: 
    }
  }

  // a WAN just added may pass its first check without changing ready and a removed one changes nothing, so neither would
  // reach firewalla. Publish once, after every WAN has finished its first check and after a pending switch. Not during a
  // reapply either: firewalla reloads on it and would read the config before it is saved; the next check publishes it
  _announceWANChanges(checkedIntf = null, failures = []) {
    const names = Object.keys(this._wanStatus);
    const added = names.find(i => this._wanStatus[i].unannounced);
    if (!added && !this._wanRemoved)
      return;
    if (pl.isApplyInProgress() || names.some(i => this._wanStatus[i].untested || this._wanStatus[i].plugin.isPendingTest()))
      return;
    for (const i of names)
      delete this._wanStatus[i].unannounced;
    delete this._wanRemoved;
    // firewalla needs the interface of the change in the status, a removed one is not there any more
    const intf = added || names.find(i => this._wanStatus[i].active) || names[0];
    if (!intf)
      return;
    const changeDesc = {intf, ready: this._wanStatus[intf].ready, wanSwitched: false, failures: intf === checkedIntf ? failures : [], noNotify: true};
    this.log.info(`Announce WAN changes on ${intf}`);
    if (!_.isEmpty(this._pendingChangeDescs))
      this._pendingChangeDescs.push(changeDesc);
    else
      this._publishWANConnChangeWithStatus(changeDesc);
  }

  // in seconds
  getApplyTimeoutInterval(changeDesc = {}) {
    // nothing to flap away from without an active WAN, the delay would only keep the box offline longer
    if (changeDesc.ready && _.isEmpty(this._getActiveWANNames()))
      return 0.5;
    const failures = changeDesc.failures || [];
    const carrierFailures = failures.filter((x) => x.type === 'carrier');
    const hasCarrierError = !_.isEmpty(carrierFailures);

    if(!this.lastApplyTimestamp) {
      return hasCarrierError ? 0.5 : 3;
    }

    const secondsSinceLastApply = Math.floor(new Date() / 1000 - this.lastApplyTimestamp / 1000);
    if(secondsSinceLastApply > 20) {
      return hasCarrierError ? 0.5 : 3;
    }

    return hasCarrierError ? 3 : 10;
  }

  scheduleApplyActiveGlobalDefaultRouting(changeDesc) {
    this._pendingChangeDescs = this._pendingChangeDescs || [];
    this._pendingChangeDescs.push(changeDesc);

    const timeoutInterval = this.getApplyTimeoutInterval(changeDesc);

    if (this.applyActiveGlobalDefaultRoutingTask) {
      this.log.info("Cancelled scheduled active global default routing change");
      clearTimeout(this.applyActiveGlobalDefaultRoutingTask);
    }

    this.log.info(`Going to change global default routing in ${timeoutInterval} seconds...`);
    // pending until the apply of the latest schedule has run, not one an earlier schedule started
    const generation = this._defaultRoutingApplyGeneration = (this._defaultRoutingApplyGeneration || 0) + 1;
    this._defaultRoutingApplyPending = true;
    this.applyActiveGlobalDefaultRoutingTask = setTimeout(() => {
      this.log.info("Apply active global default routing", Object.keys(this._wanStatus).map(i => {
        return {
          name: i,
          ready: this._wanStatus[i].ready,
          seq: this._wanStatus[i].seq
        };
      }));
      // in async context here
      this._applyActiveGlobalDefaultRoutingAndNotify(true).then(async () => {
        // the LAN has internet through these now, what firewalla sets up for the change can follow. Not while a later schedule is
        // still to apply
        if (this._defaultRoutingApplyGeneration === generation)
          for (const name of this._getActiveWANNames()) {
            // a WAN still active on its old association or still without the lease of its new uplink, e.g. while another WAN's
            // change was applied, is not up on the new one
            const intfPlugin = pl.getPluginInstance("interface", name);
            if (!pl.isPublishHoldJoined(name) || intfPlugin && intfPlugin.isAwaitingNewUplinkLease
              && await intfPlugin.isAwaitingNewUplinkLease().catch(() => false))
              continue;
            pl.releasePublishes(name, "routing applied").catch(() => {});
          }
        for (const desc of this._pendingChangeDescs)
          this._publishWANConnChangeWithStatus(desc);
        this._pendingChangeDescs = [];
      }).catch((err) => {
        this.log.error("Failed to apply active global default routing", err.message);
      }).finally(() => {
        if (this._defaultRoutingApplyGeneration === generation)
          this._defaultRoutingApplyPending = false;
      });
    }, timeoutInterval * 1000);
  }

  // a change of the active default route scheduled, e.g. on a passed WAN check, and not applied yet
  isDefaultRoutingApplyPending() {
    return this._defaultRoutingApplyPending === true;
  }

  async enrichWanStatus(wanStatus) {
    if (wanStatus) {
      const result = {};
      for (const i of Object.keys(wanStatus).sort((a, b) => wanStatus[a].seq - wanStatus[b].seq)) {
        const ifacePlugin = pl.getPluginInstance("interface",i);
        if (ifacePlugin && ifacePlugin.networkConfig && ifacePlugin.networkConfig.meta &&
            ifacePlugin.networkConfig.meta.name && ifacePlugin.networkConfig.meta.uuid &&
            ('ready' in wanStatus[i]) && ('active' in wanStatus[i]) ) {
          result[i] = {
            wan_intf_name: ifacePlugin.networkConfig.meta.name,
            wan_intf_uuid: ifacePlugin.networkConfig.meta.uuid,
            seq: wanStatus[i].seq,
            ready: wanStatus[i].ready,
            active: wanStatus[i].active,
            inUse: wanStatus[i].inUse
          };
          if (wanStatus[i].backup)
            result[i].backup = true;
          const ip4s = await ifacePlugin.getIPv4Addresses();
          if (ip4s) {
            result[i].ip4s = ip4s
          }
        }
      };
      return result;
    }
    return null;
  }

  // not awaited by the callers, the status is read when the publish runs. An untested WAN is left out, its ready is not a
  // result yet, and the announcement adds it once it has one
  _publishWANConnChangeWithStatus(changeDesc) {
    const states = _.omitBy(this.getWANConnStates(), (s, i) => this._wanStatus[i].untested);
    this.enrichWanStatus(states).then((enrichedWanStatus) => {
      if (enrichedWanStatus) {
        changeDesc.currentStatus = enrichedWanStatus;
        this.publishWANConnChange(changeDesc);
      }
    }).catch((err) => {
      this.log.error("Failed to enrich WAN status", err.message);
    });
  }

  async publishWANConnChange(changeDesc) {
    this.log.info("publish WAN :",changeDesc);

    // publish to redis db used by Firewalla
    await pclient.publishAsync(Message.MSG_FR_WAN_CONN_CHANGED, JSON.stringify(changeDesc)).catch((err) => {});
  }

  async processWANConnChange() {
    const state = this.isAnyWanConnected();
    const anyUp = state && state.connected;
    const lastAnyUp = this.lastAnyUp;
    if (anyUp === lastAnyUp) {
      return;
    }

    this.lastAnyUp = anyUp;

    if(anyUp) {
      await this.notifyAnyWanUp(state);
    } else {
      await this.notifyAllWanDown(state);
    }
  }

  async notifyAnyWanUp(state) {
    this.log.info("at least one wan is back online, publishing redis message and set led...");
    await platform.ledAnyNetworkUp();
    await pclient.publishAsync(Message.MSG_FR_WAN_CONN_ANY_UP, JSON.stringify(state)).catch((err) => {});
  }

  async notifyAllWanDown(state) {
    this.log.info("all wan are down, publishing redis message and set led...");
    await platform.ledAllNetworkDown();
    await pclient.publishAsync(Message.MSG_FR_WAN_CONN_ALL_DOWN, JSON.stringify(state)).catch((err) => {});
    await pclient.publishAsync(Message.MSG_FIRERESET_BLUETOOTH_CONTROL, "1").catch((err) => {});
  }

  isAnyWanConnected() {
    const states = this.getWANConnStates();
    let connected = false;
    const subStates = {};
    for(const intf in states) {
      const state = states[intf];
      if(state.ready) {
        connected = true;
      }
      subStates[intf] = {active: state.ready};
    }
    return {
      connected,
      wans: subStates
    };
  }
}


module.exports = RoutingPlugin;
