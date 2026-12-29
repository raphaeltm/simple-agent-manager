/** Metadata-only choices owned by the launching person. No credential values or refs leave here. */
import { getAgentDefinition, isValidAgentType } from '@simple-agent-manager/shared';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';

import * as schema from '../db/schema';
import type { Env } from '../env';
import { listProfiles } from './agent-profiles';
import { listOwnCredentialLimitsByReferences } from './credential-limit-events/read';
import {
  isRunAccountDialectCompatible,
  isRunAgentCredentialKindCompatible,
  readRunAccountSettings,
} from './run-agent-configuration';

export async function listDispatchAccounts(
  env: Env,
  input: { userId: string; projectId: string; agentType?: string }
) {
  const db = drizzle(env.DATABASE, { schema });
  const [accounts, profiles, attachments] = await Promise.all([
    db
      .select({
        id: schema.ccConfigurations.id,
        name: schema.ccConfigurations.name,
        ownerId: schema.ccConfigurations.ownerId,
        agentType: schema.ccConfigurations.consumerTarget,
        active: schema.ccConfigurations.isActive,
        credentialId: schema.ccCredentials.id,
        credentialOwnerId: schema.ccCredentials.ownerId,
        credentialActive: schema.ccCredentials.isActive,
        kind: schema.ccCredentials.kind,
        settingsJson: schema.ccConfigurations.settingsJson,
      })
      .from(schema.ccConfigurations)
      .innerJoin(
        schema.ccCredentials,
        and(
          eq(schema.ccCredentials.id, schema.ccConfigurations.credentialId),
          eq(schema.ccCredentials.ownerId, input.userId)
        )
      )
      .where(
        and(
          eq(schema.ccConfigurations.ownerId, input.userId),
          eq(schema.ccConfigurations.consumerKind, 'agent'),
          ...(input.agentType ? [eq(schema.ccConfigurations.consumerTarget, input.agentType)] : [])
        )
      )
      .orderBy(schema.ccConfigurations.name, schema.ccConfigurations.id),
    listProfiles(db, input.projectId, input.userId, env),
    db
      .select({
        configurationId: schema.ccProfileAttachments.configurationId,
        profileId: schema.ccProfileAttachments.agentProfileId,
        active: schema.ccProfileAttachments.isActive,
      })
      .from(schema.ccProfileAttachments)
      .where(eq(schema.ccProfileAttachments.userId, input.userId)),
  ]);
  const own = accounts.filter(
    (account) =>
      account.ownerId === input.userId &&
      account.credentialOwnerId === input.userId &&
      isValidAgentType(account.agentType)
  );
  const usage = await listOwnCredentialLimitsByReferences(env, {
    userId: input.userId,
    references: own.map((account) => `cc_credentials:${account.credentialId}`),
  });
  return {
    accounts: own.map((account) => {
      const settings = readRunAccountSettings(account.settingsJson);
      const defaultProvider = isValidAgentType(account.agentType)
        ? getAgentDefinition(account.agentType)?.provider
        : null;
      return {
        id: account.id,
        name: account.name,
        agentType: account.agentType,
        provider: typeof settings?.providerId === 'string' ? settings.providerId : defaultProvider,
        kind: account.kind,
        active: account.active && account.credentialActive,
        compatible:
          settings !== null &&
          isRunAgentCredentialKindCompatible(account.agentType, account.kind) &&
          isRunAccountDialectCompatible(account.agentType, settings.dialect),
        windows:
          usage.credentials.find(
            (entry) => entry.credentialReference === `cc_credentials:${account.credentialId}`
          )?.windows ?? [],
        profiles: profiles
          .filter((profile) =>
            attachments.some(
              (pin) => pin.configurationId === account.id && pin.profileId === profile.id
            )
          )
          .map((profile) => ({
            id: profile.id,
            name: profile.name,
            agentType: profile.agentType,
            active: attachments.some(
              (pin) =>
                pin.active && pin.configurationId === account.id && pin.profileId === profile.id
            ),
          })),
      };
    }),
    profiles: profiles.map((profile) => ({
      id: profile.id,
      name: profile.name,
      agentType: profile.agentType,
      model: profile.model,
      effort: profile.effort,
    })),
    note: 'Usage is the latest recorded sample, not a live quote. Active metadata does not guarantee provider entitlement. Account overrides are validated again at dispatch and boot.',
  };
}
