// What the project endpoints answer with (mirrors src/web/api.ts).
import type { ProjectEventKind, ProjectMemberRow, ProjectRoleKey, ProjectStatus, ProjectTaskPriority, ProjectTaskStatus } from './db.js';
import type { AgentStatus } from './screen.js';

export interface ProjectRolePreset {
  key: ProjectRoleKey;
  title: string;
  badge: string;
  defaultAgent: 'agy' | 'claude' | 'codex';
  defaultWorktree: boolean;
  duty: string;
  /** one the person added */
  own?: { id: number; subagents: boolean };
}

export interface ProjectTemplate {
  id: string;
  name: string;
  desc: string;
  members: {
    roleKey: ProjectRoleKey;
    roleTitle: string;
    agent: 'agy' | 'claude' | 'codex';
    useWorktree: boolean;
    /** left out: as the role has it */
    subagents?: boolean;
    worktreeBranch?: string;
    duty: string;
  }[];
}

export interface ProjectMemberInfo {
  id: number;
  projectId: number;
  sessionId: number | null;
  sessionName: string;
  roleKey: ProjectRoleKey;
  /** all its duties, roleKey being the first */
  roleKeys: ProjectRoleKey[];
  roleTitle: string;
  duty: string;
  agent: 'agy' | 'claude' | 'codex';
  args: string;
  worktreeBranch: string;
  subagents: boolean;
  /** the name of the member that took it on; '' if the person did */
  hiredBy: string;
  lead: boolean;
  canStaff: boolean;
  canBroadcast: boolean;
  /** exchanges messages: without that no teammate reaches it */
  agentMail: boolean;
  status: AgentStatus;
  activityAt: number;
  position: number;
}

export interface ProjectTask {
  id: number;
  projectId: number;
  title: string;
  description: string;
  status: ProjectTaskStatus;
  priority: ProjectTaskPriority;
  assigneeMemberId: number | null;
  assigneeTitle: string;
  branch: string;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  /** the plan, as YYYY-MM-DD ('' = none) */
  startOn: string;
  dueOn: string;
  /** 0: not done */
  doneAt: number;
}

export interface ProjectEvent {
  id: number;
  projectId: number;
  kind: ProjectEventKind;
  title: string;
  content: string;
  fromName: string;
  targets: string[];
  createdAt: number;
}

export interface ProjectTimelineEntry {
  key: string;
  source: 'event' | 'mail';
  kind: ProjectEventKind | 'mail';
  title: string;
  from: string;
  fromId?: number | null;
  /** sent by tmux-web itself (instructions, reminders), not by a member */
  system?: boolean;
  to?: string;
  toId?: number | null;
  targets?: string[];
  text: string;
  status?: string;
  ask?: boolean;
  at: number;
}

export interface ProjectKvEntry {
  id: number;
  projectId: number;
  key: string;
  value: string;
  category: string;
  note: string;
  sensitive: boolean;
  updatedBy: string;
  updatedAt: number;
}

export interface ProjectSummary {
  id: number;
  name: string;
  goal: string;
  hostId: number;
  hostName: string;
  cwd: string;
  docDir: string;
  baseBranch: string;
  folderId: number | null;
  status: ProjectStatus;
  maxRounds: number;
  devLimit: number;
  createdAt: number;
  updatedAt: number;
  memberCount: number;
  busyCount: number;
  waitingCount: number;
  openTasks: number;
  doneTasks: number;
  taskCounts: Record<ProjectTaskStatus, number>;
  /** where it stands, in the lead's words */
  stage: string;
  members: { id: number; sessionId: number | null; roleKey: ProjectRoleKey; roleTitle: string; lead: boolean; status: AgentStatus; agent: ProjectMemberRow['agent']; task: string }[];
}

export interface ProjectDetail extends Omit<ProjectSummary, 'members'> {
  members: ProjectMemberInfo[];
  tasks: ProjectTask[];
  kv: ProjectKvEntry[];
  timeline: ProjectTimelineEntry[];
  /** there are messages before these: projects/:id/timeline */
  timelineMore: boolean;
  /** kept by the lead (`tw board set`) */
  board: ProjectBoard | null;
  roundsUsed: number;
  budgetPaused: boolean;
}

export interface ProjectBoard {
  /** the first line of the goal; on record, what the lead once wrote for it (no longer shown) */
  aim: string;
  stage: string;
  now: string;
  next: string;
  risk: string;
  /** what the board is made of, in order: BOARD_PARTS and names of blocks; the lead picks what suits the project */
  show: string[];
  /** the lead's own: figures, tables, lists, in Markdown */
  blocks: { name: string; text: string }[];
  by: string;
  at: number;
}
