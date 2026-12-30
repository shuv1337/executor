import { Schema } from "effect";

export const Delivery = Schema.Literals(["not_sent", "unknown_outcome"]);
export type Delivery = typeof Delivery.Type;
