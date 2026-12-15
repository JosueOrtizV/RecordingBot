export interface User {
  id: string;
  email: string;
  name: string;
  pictureUrl?: string;
  botDisplayName: string;
  role?: 'admin' | 'user';
  isActive?: boolean;
  lastLoginAt?: string;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  pictureUrl?: string;
  botDisplayName: string;
  role: 'admin' | 'user';
  isActive: boolean;
  createdAt: string;
  lastLoginAt?: string;
  totalRecordings: number;
  totalDurationSeconds: number;
}

export interface AdminStats {
  totalUsers: number;
  activeUsers: number;
  suspendedUsers: number;
  adminUsers: number;
  totalRecordings: number;
  totalDurationSeconds: number;
}

export interface UserSettings {
  user_id: string;
  enable_video: boolean;
  enable_audio: boolean;
  enable_transcription: boolean;
  drive_folder_name: string;
  drive_folder_id?: string;
  max_recording_minutes: number;
  auto_join: boolean;
  telegram_chat_id?: string;
  minutes_prompt?: string;
}

export interface ScheduledMeeting {
  id: string;
  user_id: string;
  calendar_event_id: string;
  title: string;
  meet_url: string;
  start_time: string;
  end_time: string;
  will_record: boolean;
  recording_mode: 'video' | 'audio' | 'transcript_only';
  block_reason?: string | null;
}

export interface Recording {
  id: string;
  user_id: string;
  owner_user_id?: string;
  meeting_title: string;
  meeting_url: string;
  calendar_event_id?: string;
  drive_file_id?: string;
  drive_url?: string;
  duration_seconds?: number;
  recording_mode: 'video' | 'audio' | 'transcript_only';
  source?: 'bot' | 'browser_capture' | 'manual_upload';
  status: 'pending' | 'uploading' | 'recording' | 'paused' | 'processing' | 'completed' | 'failed' | 'cancelled';
  error_message?: string;
  has_transcript: boolean;
  transcript_text?: string;
  ai_minutes_text?: string;
  share_token?: string;
  share_access?: 'private' | 'registered' | 'public';
  owner_name?: string;
  owner_email?: string;
  is_drive_owner?: boolean;
  shared_with?: Array<{
    id: string;
    name: string;
    email: string;
    avatar_url?: string;
    is_drive_owner: boolean;
  }>;
  started_at: string;
  started_at_local?: string;
  completed_at?: string;
  created_at: string;
}

export interface BlocklistItem {
  id: string;
  user_id: string;
  match_type: 'url' | 'title_contains' | 'event_id';
  match_value: string;
  reason?: string;
  created_at: string;
}

export interface WorkerStatus {
  workers: {
    total: number;
    active: number;
    idle: number;
  };
  capacity?: {
    loadPercentage: number;
    videoCount: number;
    audioCount: number;
    textCount: number;
    maxVideo: number;
    maxAudio: number;
    availableVideoSlots: number;
    availableAudioSlots: number;
    statusLabel: string;
  };
  queue: {
    pending: number;
    processing: number;
  };
  activeRecordings: Array<{
    id: string;
    meeting_title: string;
    meeting_url: string;
    recording_mode: string;
    status?: string;
    started_at: string;
    user_name: string;
  }>;
}

export interface RecordingStats {
  totalCount: number;
  totalSeconds: number;
  completedCount: number;
  withTranscriptCount: number;
  countsByRange: {
    today: number;
    week: number;
    month: number;
    all: number;
  };
}

export type BotGoogleAuthMode = 'authenticated' | 'anonymous';
export type BotSessionStatus = 'unconfigured' | 'active' | 'expired' | 'error';

export interface AdminBotAuthView {
  mode: BotGoogleAuthMode;
  fallbackEnabled: boolean;
  sessionStatus: BotSessionStatus;
  accountName: string | null;
  accountEmail: string | null;
  hasSession: boolean;
  lastVerifiedAt: string | null;
  lastRefreshedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface PublicBotAuthSummary {
  mode: BotGoogleAuthMode;
  fallbackEnabled: boolean;
  accountName: string | null;
  hasActiveAccount: boolean;
}

