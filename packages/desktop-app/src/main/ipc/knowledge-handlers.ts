import { BrowserWindow, ipcMain } from 'electron';
import type { ClientId } from '@singularity/knowledge-mcp';
import { IPC_CHANNELS, type KnowledgeAskRequest, type KnowledgeSearchRequest } from '../../shared/types';
import type { KnowledgeService } from '../knowledge-service';

export function registerKnowledgeHandlers(service: KnowledgeService): () => void {
  const unsubscribe = service.onProgress((data) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send(IPC_CHANNELS.KNOWLEDGE_PROGRESS_EVENT, data);
    }
  });
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_DASHBOARD, () => service.dashboard());
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_REBUILD, () => {
    void service.rebuild();
    return { started: true };
  });
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_SEARCH, (_event, request: KnowledgeSearchRequest) => service.search(request));
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_ASK, (_event, request: KnowledgeAskRequest) => service.ask(request));
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_SESSION, (_event, sessionId: string) => service.session(sessionId));
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_CONFIRM_SCOPE, async (_event, input: { candidateId: string; action: 'confirm' | 'reject' }) => {
    await service.confirmCandidate(input.candidateId, input.action);
    return service.dashboard();
  });
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_MAINTAIN, (_event, input: { nodeId: string; action: 'reconfirm' | 'mark_stale' | 'archive' | 'restore'; reason: string }) =>
    service.maintain(input.nodeId, input.action, input.reason));
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_CLIENT_STATUS, () => service.clientStatuses());
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_CLIENT_INSTALL, (_event, client: ClientId) => service.install(client));
  ipcMain.handle(IPC_CHANNELS.KNOWLEDGE_CLIENT_UNINSTALL, (_event, client: ClientId) => service.uninstall(client));
  return unsubscribe;
}
