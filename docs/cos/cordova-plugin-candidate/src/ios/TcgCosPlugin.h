#import <Cordova/CDVPlugin.h>

@interface TcgCosPlugin : CDVPlugin

- (void)upload:(CDVInvokedUrlCommand *)command;
- (void)head:(CDVInvokedUrlCommand *)command;
- (void)remove:(CDVInvokedUrlCommand *)command;
- (void)signGetUrl:(CDVInvokedUrlCommand *)command;

@end
