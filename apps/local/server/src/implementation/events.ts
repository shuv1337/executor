import { GrantId, grantEventAccess, grantRefusal } from "@executor-js/mcp-auth";
import {
  EventAccessRevoked,
  EventNotVisible,
  type EventDeliveryAuthority,
  type EventSubscriber,
} from "@executor-js/sdk/core";
import { Effect, Option } from "effect";
import { localActor } from "./app-accounts.ts";
import type { LocalMcpOAuth } from "./mcp-oauth.ts";
import { localOwner } from "./owners.ts";

const administrator = "local-administrator";

export const localEventAuthority =
  (oauth: Effect.Effect<LocalMcpOAuth>) =>
  ({ subscription, app, event }: EventDeliveryAuthority) =>
    subscription.principal === administrator
      ? Effect.void
      : Effect.gen(function* () {
          const current = yield* (yield* oauth).grant(GrantId.make(subscription.principal));
          if (Option.isNone(current) || grantRefusal(current.value.grant) !== undefined)
            return yield* new EventAccessRevoked();
          const access = grantEventAccess(current.value.grant.policy, app, event);
          if (access === undefined)
            return yield* subscription.app === null || subscription.event === null
              ? new EventNotVisible()
              : new EventAccessRevoked();
          return access;
        });

export const localEventStanding =
  (oauth: Effect.Effect<LocalMcpOAuth>) => (subscription: EventSubscriber) =>
    Effect.gen(function* () {
      if (subscription.subject !== localActor || subscription.owner !== localOwner)
        return yield* new EventAccessRevoked();
      if (subscription.principal === administrator) return;
      const current = yield* (yield* oauth).grant(GrantId.make(subscription.principal));
      if (Option.isNone(current) || grantRefusal(current.value.grant) !== undefined)
        return yield* new EventAccessRevoked();
      if (
        subscription.app !== null &&
        subscription.event !== null &&
        grantEventAccess(current.value.grant.policy, subscription.app, subscription.event) ===
          undefined
      )
        return yield* new EventAccessRevoked();
    });
