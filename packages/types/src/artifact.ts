import type { AgentRole } from "./mission.js";
import type { ToolName } from "./security.js";

export type ArtifactType = "file" | "diff" | "report" | "verification";

export type ArtifactVerificationStatus = "UNVERIFIED" | "VERIFIED" | "FAILED";

export interface StructuredArtifact {
  artifactId: string;
  missionId: string;
  taskId: string;
  producingRole: AgentRole;
  producingTool: ToolName;
  artifactType: ArtifactType;
  filePath?: string;
  content?: string;
  contentRef?: string;
  summary: string;
  contentHash: string;
  createdAt: string;
  verificationStatus: ArtifactVerificationStatus;
  evidenceRef?: string;
  superseded?: boolean;
}

export interface ArtifactReference {
  artifactId: string;
  missionId: string;
  taskId: string;
  producingRole: AgentRole;
  producingTool: ToolName;
  artifactType: ArtifactType;
  filePath?: string;
  contentRef?: string;
  summary: string;
  contentHash: string;
  verificationStatus: ArtifactVerificationStatus;
  evidenceRef?: string;
  createdAt: string;
}
