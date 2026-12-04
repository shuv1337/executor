import { Effect, Option } from "effect";
import * as Session from "../Session.ts";

export const memberKey = (session: Session.Session) =>
  session.connection === undefined
    ? session.user.id
    : JSON.stringify([session.organization.id, session.user.id, session.connection.id]);

export const catalogScope = (userClient: boolean, encodeUser = false) =>
  Effect.map(Effect.option(Session.current), (found) => {
    if (Option.isNone(found)) return "app";
    const session = found.value;
    if (session.connection !== undefined)
      return `connection:${encodeURIComponent(memberKey(session))}`;
    if (!userClient) return "app";
    return `user:${encodeUser ? encodeURIComponent(session.user.id) : session.user.id}`;
  });
