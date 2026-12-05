import { closeSync, constants, lstatSync, openSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { decodeBirdDogStoredNames, type BirdDogPreset, type BirdDogRename } from './birddog-schema.js';

export class BirdDogPresetNames {
  private constructor(private readonly database: DatabaseSync) {}

  static open(path: string) {
    try {
      closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    }
    const info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077))
      throw new Error('Preset-name database must be a private regular file');
    const database = new DatabaseSync(path);
    try {
      database.exec(`
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 1000;
        CREATE TABLE IF NOT EXISTS bird_dog_preset_names (
          camera_id TEXT NOT NULL, id TEXT NOT NULL, slot INTEGER NOT NULL, label TEXT NOT NULL,
          PRIMARY KEY (camera_id, id, slot)
        ) STRICT
      `);
      return new BirdDogPresetNames(database);
    } catch (error) {
      database.close();
      throw error;
    }
  }

  read(cameraId: string, configured: readonly BirdDogPreset[]) {
    const saved = decodeBirdDogStoredNames(this.database.prepare(
      'SELECT id, slot, label FROM bird_dog_preset_names WHERE camera_id = ?',
    ).all(cameraId));
    return configured.map(preset => saved.find(row => row.id === preset.id && row.slot === preset.slot) ?? preset);
  }

  rename(command: BirdDogRename, configured: readonly BirdDogPreset[]):
    { status: 204; presets: readonly BirdDogPreset[] } | { status: 404 | 409; error: string } {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const presets = this.read(command.cameraId, configured);
      const preset = presets.find(option => option.id === command.presetId);
      if (!preset) return { status: 404, error: 'Unknown preset.' };
      if (preset.label !== command.label) {
        if (preset.label !== command.expected) return { status: 409, error: 'This preset was renamed elsewhere. Try again.' };
        if (presets.some(option => option.id !== preset.id && option.label.toLowerCase() === command.label.toLowerCase()))
          return { status: 409, error: 'A preset already has that name.' };
        this.database.prepare(`
          INSERT INTO bird_dog_preset_names (camera_id, id, slot, label) VALUES (?, ?, ?, ?)
          ON CONFLICT(camera_id, id, slot) DO UPDATE SET label = excluded.label
        `).run(command.cameraId, preset.id, preset.slot, command.label);
      }
      this.database.exec('COMMIT');
      return { status: 204, presets: presets.map(option => option.id === preset.id ? { ...option, label: command.label } : option) };
    } finally {
      if (this.database.isTransaction) this.database.exec('ROLLBACK');
    }
  }

  close() { this.database.close(); }
}
