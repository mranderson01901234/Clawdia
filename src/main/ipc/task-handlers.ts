import { IPC } from '../../shared/ipc-channels';
import { handleValidated, ipcSchemas } from '../ipc-validator';
import { getTaskDashboardItems } from '../tasks/task-dashboard';
import { getTask, getRunsForTask, getRun, updateRun, deleteTask, pauseTask, resumeTask, getExecutorForTask } from '../tasks/task-store';
import { TaskScheduler } from '../tasks/scheduler';

export interface TaskHandlerDeps {
  getTaskScheduler: () => TaskScheduler | null;
  broadcastTaskState: () => void;
  getTaskUnreadCount: () => number;
  setTaskUnreadCount: (count: number) => void;
}

export function registerTaskHandlers(deps: TaskHandlerDeps): void {
  const { getTaskScheduler, broadcastTaskState, getTaskUnreadCount, setTaskUnreadCount } = deps;

  handleValidated(IPC.TASK_LIST, ipcSchemas[IPC.TASK_LIST], async () => {
    return getTaskDashboardItems();
  });

  handleValidated(IPC.TASK_GET, ipcSchemas[IPC.TASK_GET], async (_event, { taskId }) => {
    const task = getTask(taskId);
    if (!task) return { success: false, error: 'Task not found' };
    const runs = getRunsForTask(taskId, 5);
    return { success: true, task, runs };
  });

  handleValidated(IPC.TASK_DELETE, ipcSchemas[IPC.TASK_DELETE], async (_event, { taskId }) => {
    deleteTask(taskId);
    broadcastTaskState();
    return { success: true };
  });

  handleValidated(IPC.TASK_PAUSE, ipcSchemas[IPC.TASK_PAUSE], async (_event, { taskId }) => {
    pauseTask(taskId);
    getTaskScheduler()?.onTaskPaused(taskId);
    broadcastTaskState();
    return { success: true };
  });

  handleValidated(IPC.TASK_RESUME, ipcSchemas[IPC.TASK_RESUME], async (_event, { taskId }) => {
    resumeTask(taskId);
    getTaskScheduler()?.onTaskResumed(taskId);
    broadcastTaskState();
    return { success: true };
  });

  handleValidated(IPC.TASK_RUN_NOW, ipcSchemas[IPC.TASK_RUN_NOW], async (_event, { taskId }) => {
    const result = await getTaskScheduler()?.triggerManualRun(taskId);
    broadcastTaskState();
    return { success: true, result };
  });

  handleValidated(IPC.TASK_APPROVE_RUN, ipcSchemas[IPC.TASK_APPROVE_RUN], async (_event, { runId }) => {
    // Approve: mark run as cancelled (we'll create a fresh run via triggerManualRun)
    const run = getRun(runId);
    if (!run) return { success: false, error: 'Run not found' };
    updateRun(runId, { status: 'cancelled' });
    // Trigger actual execution
    const result = await getTaskScheduler()?.triggerManualRun(run.taskId);
    broadcastTaskState();
    return { success: true, result };
  });

  handleValidated(IPC.TASK_DISMISS_RUN, ipcSchemas[IPC.TASK_DISMISS_RUN], async (_event, { runId }) => {
    updateRun(runId, { status: 'cancelled' });
    broadcastTaskState();
    return { success: true };
  });

  handleValidated(IPC.TASK_GET_UNREAD, ipcSchemas[IPC.TASK_GET_UNREAD], async () => {
    return { count: getTaskUnreadCount() };
  });

  handleValidated(IPC.TASK_CLEAR_UNREAD, ipcSchemas[IPC.TASK_CLEAR_UNREAD], async () => {
    setTaskUnreadCount(0);
    return { success: true };
  });

  handleValidated(IPC.TASK_GET_RUNS, ipcSchemas[IPC.TASK_GET_RUNS], async (_event, { taskId }) => {
    const runs = getRunsForTask(taskId, 20);
    return { success: true, runs };
  });

  handleValidated(IPC.TASK_GET_EXECUTOR, ipcSchemas[IPC.TASK_GET_EXECUTOR], async (_event, { taskId }) => {
    const executor = getExecutorForTask(taskId);
    return { success: true, executor };
  });
}
