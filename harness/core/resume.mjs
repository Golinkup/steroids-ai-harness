/**
 * Resume — Resume execution from any checkpoint
 * Clone from LangGraph: resume from checkpoint ID with full state restoration
 */
import { getCheckpointStore } from './checkpoint.mjs';
import { createHarnessGraph } from './graph-engine.mjs';
export class ResumeManager {
    checkpointStore;
    graphEngine;
    constructor(checkpointStore) {
        this.checkpointStore = checkpointStore || getCheckpointStore();
        this.graphEngine = createHarnessGraph(this.checkpointStore);
    }
    // Resume from specific checkpoint
    async resumeFromCheckpoint(checkpointId) {
        const checkpoint = await this.checkpointStore.get(checkpointId);
        if (!checkpoint) {
            throw new Error(`Checkpoint ${checkpointId} not found`);
        }
        // Restore state
        const state = await this.graphEngine.resume(checkpointId);
        return { state, engine: this.graphEngine };
    }
    // Resume from latest checkpoint for a session
    async resumeLatest(sessionId) {
        const checkpoint = await this.checkpointStore.getLatest(sessionId);
        if (!checkpoint) {
            throw new Error(`No checkpoint found for session ${sessionId}`);
        }
        return this.resumeFromCheckpoint(checkpoint.id);
    }
    // Resume from specific step
    async resumeFromStep(sessionId, step) {
        const checkpoint = await this.checkpointStore.getByStep(sessionId, step);
        if (!checkpoint) {
            throw new Error(`No checkpoint found for session ${sessionId} at step ${step}`);
        }
        return this.resumeFromCheckpoint(checkpoint.id);
    }
    // Resume from task (latest checkpoint for task)
    async resumeFromTask(taskId) {
        const checkpoints = await this.checkpointStore.getByTask(taskId);
        if (checkpoints.length === 0) {
            throw new Error(`No checkpoint found for task ${taskId}`);
        }
        const latest = checkpoints[checkpoints.length - 1];
        return this.resumeFromCheckpoint(latest.id);
    }
    // List available resume points
    async listResumePoints(options) {
        let checkpoints = [];
        if (options.checkpointId) {
            const cp = await this.checkpointStore.get(options.checkpointId);
            if (cp)
                checkpoints = [cp];
        }
        else if (options.sessionId) {
            checkpoints = await this.checkpointStore.getBySession(options.sessionId);
        }
        else if (options.taskId) {
            checkpoints = await this.checkpointStore.getByTask(options.taskId);
        }
        else if (options.latest) {
            // Would need a method to get latest across all sessions
            checkpoints = [];
        }
        return checkpoints.map(cp => ({
            id: cp.id,
            sessionId: cp.state.sessionId,
            taskId: cp.state.task.id,
            step: cp.step,
            description: cp.description,
            createdAt: cp.createdAt,
        }));
    }
    // Create a new engine with restored state (for continuing execution)
    async createEngineFromCheckpoint(checkpointId) {
        const { state, engine } = await this.resumeFromCheckpoint(checkpointId);
        // Engine already has state restored
        return engine;
    }
}
// CLI helper for resume command
export async function resumeCommand(args) {
    const manager = new ResumeManager();
    // Parse args: --checkpoint <id> | --session <id> | --task <id> | --step <n> | --latest
    let checkpointId;
    let sessionId;
    let taskId;
    let step;
    let latest = false;
    for (let i = 0; i < args.length; i++) {
        switch (args[i]) {
            case '--checkpoint':
                checkpointId = args[++i];
                break;
            case '--session':
                sessionId = args[++i];
                break;
            case '--task':
                taskId = args[++i];
                break;
            case '--step':
                step = parseInt(args[++i], 10);
                break;
            case '--latest':
                latest = true;
                break;
        }
    }
    let result;
    if (checkpointId) {
        result = await manager.resumeFromCheckpoint(checkpointId);
    }
    else if (sessionId && step !== undefined) {
        result = await manager.resumeFromStep(sessionId, step);
    }
    else if (sessionId) {
        result = await manager.resumeLatest(sessionId);
    }
    else if (taskId) {
        result = await manager.resumeFromTask(taskId);
    }
    else if (latest) {
        // Would need global latest
        console.error('Global latest not implemented; use --session or --task');
        process.exit(1);
    }
    else {
        console.error('Usage: resume --checkpoint <id> | --session <id> [--step <n>] | --task <id> | --latest');
        process.exit(1);
    }
    console.log(`Resumed from checkpoint ${result.state.sessionId} at step ${result.state.task.currentStep}`);
    console.log(`Task: ${result.state.task.description}`);
    console.log(`Next node: ${result.engine.getState()?.task.plan[result.state.task.currentStep]?.description || 'complete'}`);
}
export async function resumeFrom(arg) {
    const manager = new ResumeManager();
    if (typeof arg === 'string') {
        const { engine } = await manager.resumeFromCheckpoint(arg);
        return engine;
    }
    if (arg.checkpointId) {
        const { engine } = await manager.resumeFromCheckpoint(arg.checkpointId);
        return engine;
    }
    if (arg.sessionId && arg.step !== undefined) {
        const { engine } = await manager.resumeFromStep(arg.sessionId, arg.step);
        return engine;
    }
    if (arg.sessionId) {
        const { engine } = await manager.resumeLatest(arg.sessionId);
        return engine;
    }
    if (arg.taskId) {
        const { engine } = await manager.resumeFromTask(arg.taskId);
        return engine;
    }
    throw new Error('Invalid resume options: provide checkpointId, sessionId, taskId, or latest');
}
