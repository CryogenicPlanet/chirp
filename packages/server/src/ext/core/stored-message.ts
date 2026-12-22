import { Message } from "@comms/protocol/messages";
import { Schema } from "effect";

/** A message row as SQL returns it, with tags and meta still encoded. */
export const StoredMessage = Schema.Struct({
	...Message.fields,
	tags: Schema.fromJsonString(Schema.Array(Schema.String)),
	meta: Schema.fromJsonString(Schema.JsonObject),
});
