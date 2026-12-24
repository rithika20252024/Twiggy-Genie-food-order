import { route } from "../src/server.js";

export default async function handler(req, res) {
  return route(req, res);
}
