// SPDX-License-Identifier: AGPL-3.0-only
// Copyright 2026-present the Unsloth AI Inc. team. All rights reserved. See /studio/LICENSE.AGPL-3.0

import { Bot } from "lucide-react";
import type { ChildView } from "./child-view";
import type { PanelView } from "./panel-controller";
import { PanelEmpty } from "./panel-empty";
import type { CodingRun } from "./run-session";
import { AgentRows, useChildState, usePendingRequests } from "./subagent-card";
import { toSubagents } from "./workspace-model";

function AgentList({ view, run }: { view: ChildView; run: CodingRun | null }) {
  const state = useChildState(view);
  const agents = toSubagents(state?.attempts ?? [], usePendingRequests(run));
  if (!agents.length)
    return <PanelEmpty icon={Bot} title="No subagents in this chat yet" />;
  return (
    <section aria-label="Subagents" className="overflow-y-auto p-4">
      <AgentRows agents={agents} />
    </section>
  );
}

export const agentsPanel: PanelView<"agents"> = {
  title: () => "Agents",
  Body: ({ host }) =>
    host.agentsHint ? (
      <PanelEmpty icon={Bot} title="Agents" detail={host.agentsHint} />
    ) : host.children ? <AgentList view={host.children} run={host.run} /> : null,
};
