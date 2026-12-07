// This module MUST be the first main import: selection precedes settings and service evaluation.
import { app } from 'electron';
import { startupProfile } from './profile-args';
import { existingProfile } from './profile';

const selected = startupProfile(process.argv, process.env.PURPLEFLOW_USER_DATA);
if (selected) app.setPath('userData', selected);
else {
  const legacy = existingProfile(app.getPath('appData'));
  if (legacy) app.setPath('userData', legacy);
}
