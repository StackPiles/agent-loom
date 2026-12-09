/** Use the exact predicate in the partial index and its lookup queries. */
export const MESSAGE_OUTPUT_PREDICATE = "json_extract(data,'$.authorType')='bot' AND json_type(data,'$.targetUser') IS NOT 'true' AND coalesce(json_array_length(data,'$.targetBotIds'),0)=0";
export const MESSAGE_OUTPUT_INDEX = 'objects_message_output_refs';

/** Known optional indexes. Older v1 archives remain readable; unknown schema is refused. */
export const HISTORY_INDEX_SQL = {
  objects_message_room_created:
    "CREATE INDEX objects_message_room_created ON objects(json_extract(data,'$.roomId'),created_at) WHERE kind='messages'",
  objects_message_task_created:
    "CREATE INDEX objects_message_task_created ON objects(json_extract(data,'$.taskId'),created_at) WHERE kind='messages'",
  objects_activity_room_created:
    "CREATE INDEX objects_activity_room_created ON objects(json_extract(data,'$.roomId'),created_at,id) WHERE kind='activities'",
  objects_activity_task_created:
    "CREATE INDEX objects_activity_task_created ON objects(json_extract(data,'$.taskId'),created_at,id) WHERE kind='activities'",
  [MESSAGE_OUTPUT_INDEX]:
    "CREATE INDEX " + MESSAGE_OUTPUT_INDEX + " ON objects(json_extract(data,'$.taskId'),created_at,json_extract(data,'$.createdAt'),id) WHERE kind='messages' AND json_type(data,'$.taskId')='text' AND " + MESSAGE_OUTPUT_PREDICATE,
} as const;
