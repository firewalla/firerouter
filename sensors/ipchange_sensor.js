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

const Sensor = require("./sensor.js");
const pl = require('../plugins/plugin_loader.js');
const event = require('../core/event.js');

const sclient = require('../util/redis_manager.js').getSubscriptionClient();
const fwpclient = require('../util/redis_manager.js').getPublishClient();

class IPChangeSensor extends Sensor {

  async run() {
    sclient.on("message", (channel, message) => {
      let eventType = event.EVENT_IP_CHANGE;
      switch (channel) {
        case "pppoe.ip_change":
        case "dhclient.ip_change": {
          eventType = event.EVENT_IP_CHANGE;
          break;
        }
        case "dhcpcd6.ip_change": {
          eventType = event.EVENT_IP6_CHANGE;
          break;
        }
        case "dhcpcd6.pd_change":
          eventType = event.EVENT_PD_CHANGE;
          break;
        case "dhcpcd6.dns_change":
          eventType = event.EVENT_DNS6_CHANGE;
          break;
        case "pppoe.ipv6_up":
          eventType = event.EVENT_PPPOE_IPV6_UP;
          break;
        default:
          return;
      }
      const iface = message;
      const intfPlugin = pl.getPluginInstance("interface", iface);
      if (intfPlugin) {
        // a check that passed before no longer holds from now on, not only once the delayed event arrives
        if (typeof intfPlugin.noteStateChange === "function")
          intfPlugin.noteStateChange();
        if (channel === "dhclient.ip_change" && intfPlugin.isWAN()) {
          // the lease's nameservers are known now, the event below waits for the delay and the apply lock before writing them,
          // while LAN dnsmasq reads the WAN's resolv.conf as soon as it changes
          intfPlugin.applyDnsSettings().catch((err) => {
            this.log.error(`Failed to apply DNS settings on ${iface}`, err.message);
          });
        }
        const e = event.buildEvent(eventType, { intf: iface });
        if (this.config.delay) {
          setTimeout(() => {
            intfPlugin.propagateEvent(e);
          }, this.config.delay * 1000);
        } else {
          intfPlugin.propagateEvent(e);
        }
        if (eventType === event.EVENT_IP_CHANGE && typeof intfPlugin.onLeaseChanged === "function")
          intfPlugin.onLeaseChanged();
        const uuid = intfPlugin.networkConfig && intfPlugin.networkConfig.meta && intfPlugin.networkConfig.meta.uuid;
        if (uuid) {
          // publish to redis db used by Firewalla
          fwpclient.publish("firerouter.iface.ip_change", uuid);
        }
      }
    });

    sclient.subscribe("dhclient.ip_change");
    sclient.subscribe("pppoe.ip_change");
    sclient.subscribe("dhcpcd6.ip_change");
    sclient.subscribe("dhcpcd6.pd_change");
    sclient.subscribe("dhcpcd6.dns_change");
    sclient.subscribe("pppoe.ipv6_up");
  }
}

module.exports = IPChangeSensor;