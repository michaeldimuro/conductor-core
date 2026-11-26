import type { ConnectorTemplate } from '../contracts/services.js';
import { BUSINESS_TEMPLATES } from './templates/business.js';
import { CORE_TEMPLATES } from './templates/core.js';
import { ENGINEERING_TEMPLATES } from './templates/engineering.js';
import { KEY_TEMPLATES, KEYLESS_TEMPLATES } from './templates/local.js';
import { GOOGLE_TEMPLATES } from './templates/google.js';
import { SIGN_IN_TEMPLATES } from './templates/signin.js';
import { TOOLKIT_APP_TEMPLATES } from './templates/toolkits.js';

/**
 * Catalog templates (PRD "Catalog parity with Paperclip", FR-11). Config never
 * holds a secret: values are `{ secretRef: '<NAME>' }`, resolved under the
 * connector's (or grant's) auth ref at connect time.
 */
const TEMPLATES: ConnectorTemplate[] = [
  ...CORE_TEMPLATES, ...SIGN_IN_TEMPLATES, ...GOOGLE_TEMPLATES, ...TOOLKIT_APP_TEMPLATES, ...ENGINEERING_TEMPLATES, ...BUSINESS_TEMPLATES, ...KEY_TEMPLATES, ...KEYLESS_TEMPLATES,
];

export function connectorCatalog(): ConnectorTemplate[] {
  return structuredClone(TEMPLATES);
}

export function findTemplate(id: string | null | undefined): ConnectorTemplate | undefined {
  return id ? TEMPLATES.find((t) => t.id === id) : undefined;
}
