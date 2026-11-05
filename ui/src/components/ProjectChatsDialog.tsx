import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { List, MessageCircle } from "lucide-react";
import type { Agent } from "@paperclipai/shared";
import { agentChatsApi } from "@/api/agentChats";
import { describeError } from "@/api/errors";
import { agentsApi } from "@/api/agents";
import { ChatHoverInfo } from "@/components/ChatHoverInfo";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useAgentChatEnabled } from "@/hooks/useAgentChatEnabled";
import { useNavigate } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";

const DEFAULT_CHAT_AGENT = "projectmanager";

/**
 * Chat button for a project header. Click resumes the project's latest chat; with no chats yet it opens the
 * dialog to start one. "All chats" always opens the dialog (list + new chat).
 */
export function ProjectChatButton({ companyId, projectId, projectName }: { companyId: string; projectId: string; projectName: string }) {
  const { enabled } = useAgentChatEnabled();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [resuming, setResuming] = useState(false);
  if (!enabled) return null;

  async function resumeLatest() {
    if (resuming) return;
    setResuming(true);
    try {
      const chats = await client.fetchQuery({
        queryKey: [...queryKeys.agentChats.list(companyId), "project", projectId],
        queryFn: () => agentChatsApi.list(companyId, { projectId }),
        staleTime: 0,
      });
      if (chats[0]) navigate(`/chats/c/${chats[0].id}`);
      else setOpen(true);
    } catch {
      setOpen(true);
    } finally {
      setResuming(false);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" size="sm" disabled={resuming} onClick={() => { void resumeLatest(); }}>
        <MessageCircle aria-hidden="true" className="size-4" />
        Chat
      </Button>
      <Button type="button" variant="ghost" size="sm" aria-label="All chats" title="All chats" onClick={() => setOpen(true)}>
        <List aria-hidden="true" className="size-4" />
      </Button>
      {open && <ProjectChatsDialog companyId={companyId} projectId={projectId} projectName={projectName} onClose={() => setOpen(false)} />}
    </>
  );
}

function ProjectChatsDialog({ companyId, projectId, projectName, onClose }: { companyId: string; projectId: string; projectName: string; onClose: () => void }) {
  const navigate = useNavigate();
  const client = useQueryClient();
  const chats = useQuery({
    queryKey: [...queryKeys.agentChats.list(companyId), "project", projectId],
    queryFn: () => agentChatsApi.list(companyId, { projectId }),
  });
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const choices = (agents.data ?? []).filter((agent) => agent.status !== "terminated" && agent.status !== "pending_approval");
  const defaultAgent = choices.find((agent) => agent.name.toLowerCase().replace(/\s+/g, "") === DEFAULT_CHAT_AGENT) ?? choices[0];
  const [agentId, setAgentId] = useState<string | null>(null);
  const chosenId = agentId ?? defaultAgent?.id ?? "";
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agentName = (id: string | null | undefined) => agents.data?.find((agent: Agent) => agent.id === id)?.name ?? "Agent";

  async function startChat() {
    if (!chosenId || starting) return;
    setStarting(true);
    setError(null);
    try {
      const chat = await agentChatsApi.open(companyId, chosenId, { projectId, new: true });
      void client.invalidateQueries({ queryKey: queryKeys.agentChats.list(companyId) });
      navigate(`/chats/c/${chat.id}`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t start chat. Try again.");
      setStarting(false);
    }
  }

  const latest = chats.data?.[0];
  function openChat(id: string) {
    navigate(`/chats/c/${id}`);
    onClose();
  }
  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent aria-describedby={undefined} className="gap-4 sm:max-w-md">
        <DialogTitle>Chats about {projectName}</DialogTitle>
        {chats.isPending ? <p role="status" className="text-sm text-muted-foreground">Loading chats…</p>
          : chats.error ? <p role="alert" className="text-sm text-destructive">Couldn’t load chats. {describeError(chats.error).body}</p>
          : chats.data.length === 0 ? <p className="text-sm text-muted-foreground">No chats for this project yet.</p>
          : <ul className="flex max-h-72 flex-col gap-1 overflow-y-auto">
            {chats.data.map((chat) => (
              <li key={chat.id}>
                <ChatHoverInfo agentName={agentName(chat.conversationAgentId)} description={chat.chatDescription ?? null}>
                  <button type="button" onClick={() => openChat(chat.id)}
                    className="flex w-full items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-sm hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    <span className="truncate">{chat.title}{chat.id === latest?.id ? " · latest" : ""}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{agentName(chat.conversationAgentId)}</span>
                  </button>
                </ChatHoverInfo>
              </li>
            ))}
          </ul>}
        {latest && (
          <Button type="button" autoFocus onClick={() => openChat(latest.id)}>
            Resume latest chat
          </Button>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <label htmlFor="project-chat-agent" className="text-sm text-muted-foreground">New chat with</label>
          <select id="project-chat-agent" value={chosenId} onChange={(event) => setAgentId(event.target.value)}
            className="rounded-md border border-border bg-background px-2 py-1 text-sm">
            {choices.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
          <Button type="button" size="sm" className="ml-auto" disabled={!chosenId || starting} onClick={() => { void startChat(); }}>
            {starting ? "Starting…" : "New chat"}
          </Button>
        </div>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </DialogContent>
    </Dialog>
  );
}
