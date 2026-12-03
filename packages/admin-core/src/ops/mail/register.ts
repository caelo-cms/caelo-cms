// SPDX-License-Identifier: MPL-2.0

/** Epic #1893 part C — the mail ops (docs/dev/mail.md). */

import type { OperationRegistry } from "@caelo-cms/query-api";
import { finishDeclaredMailOp, recordDeclaredMailOp, reserveDeclaredMailOp } from "./deliveries.js";
import {
  getMailDesignOp,
  previewMailOp,
  sendTestMailOp,
  setMailFrameOp,
  setMailTemplatesManyOp,
} from "./design.js";
import {
  gatewayMailHealthOp,
  getGatewayMailOp,
  proposeSetGatewayMailOp,
  recordGatewayMailKeyOp,
  setGatewayMailOp,
} from "./gateway.js";
import { mailLinkKeyOp } from "./link-key.js";
import { liveMailDesignOp } from "./live.js";
import { listPluginMailCapsOp, setPluginMailCapOp } from "./plugin-caps.js";

/** Register every mail op. */
export function registerMailOps(registry: OperationRegistry): void {
  registry.register(reserveDeclaredMailOp);
  registry.register(finishDeclaredMailOp);
  registry.register(recordDeclaredMailOp);
  registry.register(getMailDesignOp);
  registry.register(setMailFrameOp);
  registry.register(setMailTemplatesManyOp);
  registry.register(previewMailOp);
  registry.register(sendTestMailOp);
  registry.register(liveMailDesignOp);
  registry.register(mailLinkKeyOp);
  registry.register(getGatewayMailOp);
  registry.register(gatewayMailHealthOp);
  registry.register(setGatewayMailOp);
  registry.register(recordGatewayMailKeyOp);
  registry.register(proposeSetGatewayMailOp);
  registry.register(listPluginMailCapsOp);
  registry.register(setPluginMailCapOp);
}
