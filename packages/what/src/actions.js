// What Framework - Server actions for client code
// The part of what-framework/server a module the browser loads needs: action()
// and revalidation, <Form> and its endpoint. It imports no renderer, stream,
// adapter or Node builtin, so a page that declares or submits an action loads
// only these modules. It is the same what-server module instance as
// what-framework/server, so an action registered here is found there.

export * from 'what-server/actions';
export * from 'what-server/form';
