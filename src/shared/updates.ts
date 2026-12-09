export interface UpdatePackage {
  name: string;
  size: number;
  installable: boolean;
}

export interface UpdateRelease {
  version: string;
  notes: string;
  packages: UpdatePackage[];
  missingDigest: boolean;
}

export interface UpdatePreferences {
  automatic: boolean;
  skipped?: string;
  remind?: { version: string; until: number };
}

export interface UpdateState {
  enabled: boolean;
  currentVersion: string;
  automatic: boolean;
  notify: boolean;
  status: 'idle' | 'checking' | 'current' | 'no-release' | 'available' | 'downloading' | 'ready' | 'saved' | 'installing';
  release?: UpdateRelease;
  activePackage?: string;
  savedPackage?: string;
  progress?: number;
  error?: 'check' | 'rate-limit' | 'download' | 'integrity' | 'install' | 'busy' | 'preferences';
}
