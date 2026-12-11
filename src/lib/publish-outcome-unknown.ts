/** A provider may have created the post, but did not return a verifiable receipt. */
export class PublishOutcomeUnknown extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublishOutcomeUnknown";
  }
}
