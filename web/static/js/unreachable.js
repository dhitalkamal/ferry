// The one error class that means "could not reach, or lost, the other device".
// Only this class lets a failed local download fall back to a server upload.
export class LocalUnreachable extends Error {
    constructor(msg) {
        super(msg);
        this.name = "LocalUnreachable";
    }
}
