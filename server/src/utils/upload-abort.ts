// RUFH-FIX [step 27]: decides whether an `UploadAbort` event applies to a request that is receiving upload data
// (issue #24). The event applies when it is newer than the request. An event from this process carries a Date. An
// event from another API process went through `JSON.stringify` in the Redis adapter of socket.io (`serverSideEmit`),
// so its time arrives as an ISO string; `string > Date` is always false, and a request held by another process was
// never aborted. The time is converted here, on receipt, and the message itself stays as it was, so API processes
// with and without this fix understand each other. A time that cannot be read applies to nothing.
// Alternatives not taken: abort for every event from another process (no clocks involved, but it can stop a newer
// request for the same upload); give every request an id and send "abort all but this one" (changes the message);
// send the time as a number (changes the message, and the receiver would still have to read the old form).
// Limit: the two times can come from the clocks of two hosts.
export const isUploadAbortNewer = (abortTime: Date | string, startTime: Date): boolean =>
  new Date(abortTime).getTime() > startTime.getTime();
