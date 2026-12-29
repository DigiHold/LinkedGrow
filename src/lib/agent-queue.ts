import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { agentQueue } from "@/lib/db/schema";

/**
 * Drops whatever is still queued for somebody the agent will not write to
 * again. Left alone, the message stays on the owner's list to approve and is
 * never sent once they do.
 */
export async function dropQueuedMessages(workspaceId: string, leadId: string): Promise<void> {
  await db
    .update(agentQueue)
    .set({ state: "skipped", updatedAt: new Date() })
    .where(
      and(
        eq(agentQueue.leadId, leadId),
        eq(agentQueue.workspaceId, workspaceId),
        inArray(agentQueue.state, ["pending", "approved"])
      )
    );
}
