import { describe, expect, it } from 'vitest';
import { checkPathSafety, isPathWithinRoot } from '../src/index.js';

describe('path-guard', () => {
  it('allows normal Windows project directories', () => {
    expect(checkPathSafety('D:\\projects\\agentmesh').safe).toBe(true);
    expect(checkPathSafety('D:\\projects\\demo-app').safe).toBe(true);
    expect(checkPathSafety('C:\\Users\\Alice\\projects\\tool').safe).toBe(true);
  });

  it('blocks drive roots, Windows system folders, and user home roots', () => {
    expect(checkPathSafety('C:\\').safe).toBe(false);
    expect(checkPathSafety('D:\\').safe).toBe(false);
    expect(checkPathSafety('C:\\Windows\\System32').safe).toBe(false);
    expect(checkPathSafety('C:\\Program Files\\Git').safe).toBe(false);
    expect(checkPathSafety('C:\\Users\\Alice').safe).toBe(false);
  });

  it('blocks sensitive credential directories and files', () => {
    expect(checkPathSafety('C:\\Users\\Alice\\.dsh').safe).toBe(false);
    expect(checkPathSafety('C:\\Users\\Alice\\.dsh\\profiles\\desktop').safe).toBe(
      false,
    );
    expect(checkPathSafety('C:\\Users\\Alice\\.ssh').safe).toBe(false);
    expect(checkPathSafety('C:\\Users\\Alice\\.gemini\\config').safe).toBe(false);
    expect(checkPathSafety('D:\\backup\\workbuddy-vault').safe).toBe(false);
    expect(checkPathSafety('D:\\repo\\.credentials.yaml').safe).toBe(false);
    expect(checkPathSafety('\\\\server\\share\\repo').safe).toBe(false);
  });

  it('checks root containment case-insensitively and blocks traversal', () => {
    expect(isPathWithinRoot('D:\\Projects\\App1', 'd:\\projects')).toBe(true);
    expect(isPathWithinRoot('D:\\Projects', 'D:\\Projects\\')).toBe(true);
    expect(isPathWithinRoot('D:\\Projects\\..\\Secret', 'D:\\Projects')).toBe(
      false,
    );
    expect(isPathWithinRoot('D:\\Projects2\\App', 'D:\\Projects')).toBe(false);
    expect(isPathWithinRoot('relative\\path', 'D:\\Projects')).toBe(false);
  });
});
