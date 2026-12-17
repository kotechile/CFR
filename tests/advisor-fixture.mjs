const original = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (url !== "https://api.openai.com/v1/responses") return original(url, opts);
  const { cases, question } = JSON.parse(JSON.parse(opts.body).input);
  if (
    cases.ordered !== 1000 ||
    cases.open !== 200 ||
    question !== "What should I check?"
  )
    return new Response("", { status: 400 });
  const plan = {
    hypothesis: "The requested quantity may never have been confirmed.",
    alternative: "A later change could have reduced the promise.",
    nextCheck: "Compare original and revised schedule lines.",
    source: "Order confirmations",
    fields: "Order line, revision, quantity and time",
    disproof: "An intact promise would challenge both explanations.",
  };
  return Response.json({
    status: "completed",
    output: [
      {
        type: "message",
        content: [{ type: "output_text", text: JSON.stringify(plan) }],
      },
    ],
  });
};
